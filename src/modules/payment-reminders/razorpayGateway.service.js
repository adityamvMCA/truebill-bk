const crypto = require("crypto");
const mongoose = require("mongoose");
const Razorpay = require("razorpay");

const Tenant = require("../../models/Tenant");
const {
  ensureTenantConnection,
  getReadyTenantConnection,
} = require("../../tenancy/tenantConnectionManager");
const { getTenantAccountingModels } = require("../../tenancy/tenantAccountingModels");
const { decryptTenantSecret } = require("../../utils/tenantSecretCrypto");
const customerReceiptService = require("../customer-receipts/customerReceipt.service");

const createError = (message, statusCode = 400) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
};

/**
 * Generates a deterministic RFC-4122 UUID v4 from any seed string so that
 * repeated webhooks or manual sync calls remain 100% idempotent.
 */
const deterministicUuidV4 = (seed) => {
  const buf = crypto.createHash("sha256").update(String(seed)).digest().subarray(0, 16);
  buf[6] = (buf[6] & 0x0f) | 0x40;
  buf[8] = (buf[8] & 0x3f) | 0x80;
  const hex = buf.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
};

const getTenantRazorpay = async ({ tenant }) => {
  const tenantId = tenant?._id ?? tenant?.id;
  const connection = getReadyTenantConnection(tenant);
  const models = getTenantAccountingModels(connection);
  const config = await models.PaymentReminderConfig.findOne({ tenantId }).lean();
  const rz = config?.razorpay || {};

  const keyId = String(rz.keyId || "").trim();
  const keySecret = rz.keySecretEnc ? decryptTenantSecret(rz.keySecretEnc) : "";
  const webhookSecret = rz.webhookSecretEnc ? decryptTenantSecret(rz.webhookSecretEnc) : "";

  if (!rz.enabled || !keyId || !keySecret) {
    throw createError(
      "Razorpay Payment Links are not enabled. You can optionally enable and configure Razorpay in Company Settings or Overdue Payment Reminders.",
      400,
    );
  }

  return {
    tenantId,
    connection,
    models,
    config,
    keySecret,
    webhookSecret,
    client: new Razorpay({ key_id: keyId, key_secret: keySecret }),
  };
};

const createInvoicePaymentLink = async ({ tenant, invoiceId }) => {
  if (!mongoose.isObjectIdOrHexString(invoiceId)) {
    throw createError("Invalid invoice ID");
  }

  const { tenantId, models, client } = await getTenantRazorpay({ tenant });
  const invoice = await models.SalesInvoice.findOne({
    _id: invoiceId,
    tenantId,
    status: "POSTED",
    isDeleted: { $ne: true },
  });

  if (!invoice) {
    throw createError("Posted sales invoice not found", 404);
  }
  if ((invoice.outstandingAmountPaise || 0) <= 0) {
    throw createError("This invoice has zero outstanding balance", 409);
  }

  const customer = await models.Customer.findOne({
    _id: invoice.customerId,
    tenantId,
  })
    .select("customerName email phone")
    .lean();

  const amountPaise = Number(invoice.outstandingAmountPaise);
  const payload = {
    amount: amountPaise,
    currency: "INR",
    accept_partial: true,
    first_min_partial_amount: Math.min(amountPaise, 100),
    reference_id: `${invoice.invoiceNumber}-${Date.now().toString().slice(-6)}`,
    description: `Invoice ${invoice.invoiceNumber} — ${tenant.businessName || tenant.name || "TrueBill"}`,
    customer: {
      name: customer?.customerName || invoice.customerName || "Customer",
      ...(customer?.email ? { email: customer.email } : {}),
      ...(customer?.phone || invoice.customerPhone
        ? { contact: String(customer?.phone || invoice.customerPhone).replace(/\s+/g, "") }
        : {}),
    },
    notify: {
      sms: Boolean(customer?.phone || invoice.customerPhone),
      email: Boolean(customer?.email),
    },
    notes: {
      tenantId: String(tenantId),
      invoiceId: String(invoice._id),
      invoiceNumber: String(invoice.invoiceNumber),
    },
  };

  const pl = await client.paymentLink.create(payload);

  invoice.paymentLink = {
    provider: "RAZORPAY",
    linkId: pl.id,
    shortUrl: pl.short_url,
    status: String(pl.status || "created").toUpperCase(),
    amountPaise,
    paymentId: null,
    receiptNumber: null,
    createdAt: new Date(),
    paidAt: null,
  };
  await invoice.save();

  return {
    paymentLink: invoice.paymentLink,
    invoice: invoice.toObject(),
  };
};

const reconcilePaidInvoice = async ({
  tenant,
  invoiceId,
  amountPaise,
  paymentId,
  userId = null,
  receiptMethod = "UPI",
  notes = "",
}) => {
  const tenantId = tenant?._id ?? tenant?.id;
  const connection = getReadyTenantConnection(tenant);
  const models = getTenantAccountingModels(connection);

  const invoice = await models.SalesInvoice.findOne({
    _id: invoiceId,
    tenantId,
    status: "POSTED",
    isDeleted: { $ne: true },
  });

  if (!invoice) {
    throw createError("Sales invoice not found for reconciliation", 404);
  }

  const paidPaise = Math.min(
    Number(amountPaise || 0),
    Number(invoice.outstandingAmountPaise || 0),
  );

  if (paidPaise <= 0) {
    return { alreadySettled: true, invoice: invoice.toObject(), receipt: null };
  }

  const config = await models.PaymentReminderConfig.findOne({ tenantId }).lean();
  let receiptLedgerId = config?.razorpay?.defaultReceiptLedgerId || null;

  if (!receiptLedgerId) {
    const bankLedger = await models.Ledger.findOne({
      tenantId,
      type: "BANK",
      nature: "ASSET",
      isActive: true,
    })
      .select("_id")
      .lean();
    receiptLedgerId = bankLedger?._id || null;
  }

  if (!receiptLedgerId) {
    throw createError(
      "No active Bank ledger found to record Razorpay receipt. Configure Default Bank Ledger in Reminder Settings.",
      409,
    );
  }

  let actorUserId = userId;
  if (!actorUserId && models.User) {
    const fallbackUser = await models.User.findOne({ tenantId, isActive: { $ne: false } })
      .select("_id")
      .lean();
    actorUserId = fallbackUser?._id || invoice.createdBy;
  }

  const requestId = deterministicUuidV4(`razorpay:${tenantId}:${paymentId}`);
  const amountRupees = Number((paidPaise / 100).toFixed(2));
  const todayStr = new Date().toISOString().slice(0, 10);

  const receiptResult = await customerReceiptService.createCustomerReceipt({
    tenant,
    userId: actorUserId,
    ipAddress: "razorpay-webhook",
    payload: {
      requestId,
      customerId: String(invoice.customerId),
      receiptLedgerId: String(receiptLedgerId),
      receiptDate: todayStr,
      receiptMethod: ["UPI", "CARD", "BANK_TRANSFER"].includes(receiptMethod)
        ? receiptMethod
        : "BANK_TRANSFER",
      referenceNumber: String(paymentId || ""),
      amount: amountRupees,
      allocations: [
        {
          salesInvoiceId: String(invoice._id),
          amount: amountRupees,
        },
      ],
      notes: notes || `Auto-reconciled Razorpay payment (${paymentId})`,
    },
  });

  const refreshed = await models.SalesInvoice.findById(invoice._id);
  if (refreshed) {
    refreshed.paymentLink = {
      ...(refreshed.paymentLink?.toObject?.() || refreshed.paymentLink || {}),
      provider: "RAZORPAY",
      status: refreshed.outstandingAmountPaise === 0 ? "PAID" : "PARTIALLY_PAID",
      paymentId: String(paymentId || ""),
      receiptNumber: receiptResult?.receipt?.receiptNumber || null,
      paidAt: new Date(),
    };
    await refreshed.save();
  }

  return {
    alreadySettled: false,
    receipt: receiptResult?.receipt || null,
    invoice: refreshed ? refreshed.toObject() : invoice.toObject(),
  };
};

const syncPaymentLinkStatus = async ({ tenant, userId, invoiceId }) => {
  if (!mongoose.isObjectIdOrHexString(invoiceId)) {
    throw createError("Invalid invoice ID");
  }

  const { tenantId, models, client } = await getTenantRazorpay({ tenant });
  const invoice = await models.SalesInvoice.findOne({
    _id: invoiceId,
    tenantId,
    isDeleted: { $ne: true },
  });

  if (!invoice) throw createError("Sales invoice not found", 404);
  const linkId = invoice.paymentLink?.linkId;
  if (!linkId) {
    throw createError("No Razorpay payment link exists for this invoice yet");
  }

  const pl = await client.paymentLink.fetch(linkId);
  const plStatus = String(pl.status || "created").toUpperCase();
  const amountPaid = Number(pl.amount_paid || 0);

  if (amountPaid > 0 && (invoice.outstandingAmountPaise || 0) > 0) {
    const payments = Array.isArray(pl.payments) ? pl.payments : [];
    const latestPayment = payments[payments.length - 1] || {};
    const paymentId = latestPayment.payment_id || pl.id;
    return reconcilePaidInvoice({
      tenant,
      invoiceId: invoice._id,
      amountPaise: amountPaid,
      paymentId,
      userId,
      receiptMethod: "UPI",
      notes: `Razorpay payment link ${linkId} sync`,
    });
  }

  invoice.paymentLink.status = plStatus;
  await invoice.save();

  return {
    alreadySettled: false,
    receipt: null,
    invoice: invoice.toObject(),
  };
};

const verifySignature = (rawBody, signature, secret) => {
  if (!rawBody || !signature || !secret) return false;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(rawBody)
    .digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(String(signature), "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

const handleRazorpayWebhook = async ({ rawBody, signature }) => {
  let event;
  try {
    event = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody || "{}"));
  } catch {
    throw createError("Invalid JSON webhook payload", 400);
  }

  const eventName = String(event?.event || "");
  if (!["payment_link.paid", "payment_link.partially_paid", "payment.captured"].includes(eventName)) {
    return { ignored: true, event: eventName };
  }

  const plEntity = event?.payload?.payment_link?.entity;
  const payEntity = event?.payload?.payment?.entity;
  const notes = plEntity?.notes || payEntity?.notes || {};
  const tenantId = notes?.tenantId;
  const invoiceId = notes?.invoiceId;

  if (!mongoose.isObjectIdOrHexString(tenantId) || !mongoose.isObjectIdOrHexString(invoiceId)) {
    return { ignored: true, reason: "Missing TrueBill invoice notes" };
  }

  const tenant = await Tenant.findById(tenantId).lean();
  if (!tenant) throw createError("Tenant not found", 404);

  await ensureTenantConnection(tenant);
  const connection = getReadyTenantConnection(tenant);
  const models = getTenantAccountingModels(connection);
  const config = await models.PaymentReminderConfig.findOne({ tenantId: tenant._id }).lean();

  const secret =
    (config?.razorpay?.webhookSecretEnc && decryptTenantSecret(config.razorpay.webhookSecretEnc)) ||
    (config?.razorpay?.keySecretEnc && decryptTenantSecret(config.razorpay.keySecretEnc)) ||
    process.env.RAZORPAY_WEBHOOK_SECRET ||
    "";

  if (!verifySignature(rawBody, signature, secret)) {
    throw createError("Invalid Razorpay webhook signature", 401);
  }

  const paymentId = payEntity?.id || plEntity?.id;
  const amountPaise = Number(payEntity?.amount || plEntity?.amount_paid || 0);
  const methodRaw = String(payEntity?.method || "").toUpperCase();
  const receiptMethod =
    methodRaw === "UPI" ? "UPI" : methodRaw === "CARD" ? "CARD" : "BANK_TRANSFER";

  const result = await reconcilePaidInvoice({
    tenant,
    invoiceId,
    amountPaise,
    paymentId,
    receiptMethod,
    notes: `Razorpay webhook (${eventName}) — ${paymentId}`,
  });

  return { ok: true, ...result };
};

module.exports = {
  createInvoicePaymentLink,
  syncPaymentLinkStatus,
  handleRazorpayWebhook,
};
