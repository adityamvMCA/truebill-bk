const mongoose = require("mongoose");
const {
  getReadyTenantConnection,
} = require("../../tenancy/tenantConnectionManager");
const {
  getTenantAccountingModels,
} = require("../../tenancy/tenantAccountingModels");
const { sendMail } = require("../../services/mailer");
const { sendText } = require("../../services/whatsapp");
const { normalizePhone } = require("../../services/whatsapp.service");
const MessagingSettings = require("../../models/MessagingSettings");
const MessageLog = require("../../models/MessageLog");
const {
  resolveMessageCostPaise,
  getIstMonthKey,
} = require("../../services/messaging/messagingBilling.service");
const Tenant = require("../../models/Tenant");
const { decrypt } = require("../../services/documents/secretBox");
const { encryptTenantSecret } = require("../../utils/tenantSecretCrypto");
const { resolveModuleRule } = require("../../services/documents/whatsappModuleCatalog");

const createError = (message, statusCode = 400) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
};

const getModels = (tenant) => {
  const connection = getReadyTenantConnection(tenant);
  const models = getTenantAccountingModels(connection);
  return { connection, models, tenantId: tenant._id };
};

const buildUpiLink = ({ upiId, payeeName, amountPaise, invoiceNumber }) => {
  const pa = String(upiId || "").trim();
  if (!pa) return "";
  const pn = encodeURIComponent(String(payeeName || "Business").trim());
  const am = (Number(amountPaise || 0) / 100).toFixed(2);
  const tn = encodeURIComponent(`Invoice ${invoiceNumber}`);
  return `upi://pay?pa=${encodeURIComponent(pa)}&pn=${pn}&am=${am}&cu=INR&tn=${tn}`;
};

const formatInr = (paise) =>
  `Rs. ${(Number(paise || 0) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const sendTenantWhatsAppText = async ({ tenantId, to, text }) => {
  const settings = await MessagingSettings.findOne({ tenantId })
    .select("+whatsapp.accessToken")
    .lean();
  const useDefault = Boolean(
    settings?.useDefaultNumber || settings?.provider === "truebill_default",
  );
  const hasOwnCreds = Boolean(
    !useDefault &&
      settings?.whatsapp?.accessToken &&
      settings?.whatsapp?.phoneNumberId,
  );
  const token = hasOwnCreds
    ? decrypt(settings.whatsapp.accessToken)
    : String(process.env.WHATSAPP_TOKEN || "").trim().replace(/^['"]|['"]$/g, "");
  const phoneId = hasOwnCreds
    ? String(settings.whatsapp.phoneNumberId).trim()
    : String(process.env.PHONE_NUMBER_ID || "").trim().replace(/^['"]|['"]$/g, "");
  const recipient = normalizePhone(to);

  if (token && phoneId) {
    const version = process.env.WHATSAPP_GRAPH_VERSION || "v21.0";
    const resp = await fetch(
      `https://graph.facebook.com/${version}/${phoneId}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to: recipient,
          type: "text",
          text: { body: text, preview_url: false },
        }),
      },
    );
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data?.error?.error_user_msg || data?.error?.message || "WhatsApp send failed");
    }
    return data?.messages?.[0]?.id || "sent";
  }

  return sendText({ to: recipient, text });
};

const getOverdueDashboard = async ({ tenant }) => {
  const { models, tenantId } = getModels(tenant);
  const configRaw =
    (await models.PaymentReminderConfig.findOne({ tenantId }).lean()) || {
      upiId: tenant.upi || tenant.upiId || "",
      upiPayeeName: tenant.businessName || tenant.companyName || tenant.name || "",
      autoEnabled: false,
      milestones: [3, 7, 15, 30],
      channels: ["EMAIL", "WHATSAPP"],
      messageTemplate:
        "Dear {{customerName}}, Invoice {{invoiceNumber}} for {{amount}} is overdue by {{daysOverdue}} day(s). Please arrange payment at the earliest. {{upiText}}",
      razorpay: {},
    };

  const config = {
    ...configRaw,
    razorpay: {
      enabled: Boolean(configRaw?.razorpay?.enabled),
      keyId: configRaw?.razorpay?.keyId || "",
      hasKeySecret: Boolean(configRaw?.razorpay?.keySecretEnc),
      hasWebhookSecret: Boolean(configRaw?.razorpay?.webhookSecretEnc),
      defaultReceiptLedgerId: configRaw?.razorpay?.defaultReceiptLedgerId
        ? String(configRaw.razorpay.defaultReceiptLedgerId)
        : "",
    },
  };

  const bankLedgers = await models.Ledger.find({
    tenantId,
    type: "BANK",
    nature: "ASSET",
    isActive: true,
  })
    .select("_id code name")
    .sort({ code: 1 })
    .lean();

  const now = new Date();
  const invoices = await models.SalesInvoice.find({
    tenantId,
    status: "POSTED",
    isDeleted: { $ne: true },
    paymentStatus: { $in: ["UNPAID", "PARTIALLY_PAID"] },
    outstandingAmountPaise: { $gt: 0 },
    dueDate: { $lt: now },
  })
    .sort({ dueDate: 1 })
    .limit(250)
    .lean();

  const custIds = [...new Set(invoices.map((i) => String(i.customerId)).filter(Boolean))];
  const customers = await models.Customer.find({ _id: { $in: custIds }, tenantId })
    .select("_id customerName email phone")
    .lean();
  const custMap = new Map(customers.map((c) => [String(c._id), c]));

  const recentLogs = await models.PaymentReminderLog.find({ tenantId })
    .sort({ sentAt: -1 })
    .limit(80)
    .lean();

  const lastLogByInv = new Map();
  for (const log of recentLogs) {
    const key = String(log.invoiceId);
    if (!lastLogByInv.has(key)) lastLogByInv.set(key, log);
  }

  const overdueInvoices = invoices.map((inv) => {
    const cust = custMap.get(String(inv.customerId));
    const daysOverdue = Math.max(
      1,
      Math.floor((now.getTime() - new Date(inv.dueDate).getTime()) / 86400000),
    );
    const upiLink = buildUpiLink({
      upiId: config.upiId || tenant.upi || tenant.upiId || "",
      payeeName: config.upiPayeeName || tenant.businessName || tenant.companyName || tenant.name,
      amountPaise: inv.outstandingAmountPaise,
      invoiceNumber: inv.invoiceNumber,
    });
    const lastLog = lastLogByInv.get(String(inv._id)) || null;
    return {
      _id: inv._id,
      invoiceNumber: inv.invoiceNumber,
      invoiceDate: inv.invoiceDate,
      dueDate: inv.dueDate,
      daysOverdue,
      customerId: inv.customerId,
      customerName: cust?.customerName || inv.customerName,
      customerEmail: cust?.email || "",
      customerPhone: cust?.phone || inv.customerPhone || "",
      totalAmountPaise: inv.totalAmountPaise,
      outstandingAmountPaise: inv.outstandingAmountPaise,
      upiLink,
      paymentLink: inv.paymentLink || null,
      lastReminder: lastLog,
    };
  });

  const totalOverduePaise = overdueInvoices.reduce(
    (s, inv) => s + Number(inv.outstandingAmountPaise || 0),
    0,
  );

  return {
    config,
    bankLedgers,
    overdueInvoices,
    logs: recentLogs,
    summary: {
      overdueCount: overdueInvoices.length,
      totalOverduePaise,
      over30DaysCount: overdueInvoices.filter((i) => i.daysOverdue >= 30).length,
      remindersSentCount: recentLogs.filter((l) => l.status === "SENT").length,
    },
  };
};

const saveConfig = async ({ tenant, userId, payload }) => {
  const { models, tenantId } = getModels(tenant);
  const existing = await models.PaymentReminderConfig.findOne({ tenantId }).lean();
  const milestones = Array.isArray(payload.milestones)
    ? payload.milestones.map((n) => Math.max(1, Math.floor(Number(n) || 0))).filter(Boolean)
    : existing?.milestones || [3, 7, 15, 30];
  const channels = Array.isArray(payload.channels)
    ? payload.channels.filter((c) => ["EMAIL", "WHATSAPP"].includes(c))
    : existing?.channels || ["EMAIL", "WHATSAPP"];

  const prevRz = existing?.razorpay || {};
  const rzPayload = payload.razorpay || {};
  const razorpayUpdate =
    payload.razorpay && typeof payload.razorpay === "object"
      ? {
          enabled: Boolean(rzPayload.enabled),
          keyId: String(rzPayload.keyId ?? prevRz.keyId ?? "").trim(),
          keySecretEnc: String(rzPayload.keySecret || "").trim()
            ? encryptTenantSecret(String(rzPayload.keySecret).trim())
            : (prevRz.keySecretEnc || ""),
          webhookSecretEnc: String(rzPayload.webhookSecret || "").trim()
            ? encryptTenantSecret(String(rzPayload.webhookSecret).trim())
            : (prevRz.webhookSecretEnc || ""),
          defaultReceiptLedgerId:
            rzPayload.defaultReceiptLedgerId !== undefined
              ? mongoose.isObjectIdOrHexString(rzPayload.defaultReceiptLedgerId)
                ? rzPayload.defaultReceiptLedgerId
                : null
              : prevRz.defaultReceiptLedgerId || null,
        }
      : prevRz;

  const updated = await models.PaymentReminderConfig.findOneAndUpdate(
    { tenantId },
    {
      $set: {
        upiId:
          payload.upiId !== undefined
            ? String(payload.upiId || "").trim()
            : existing?.upiId ?? String(tenant.upi || tenant.upiId || "").trim(),
        upiPayeeName:
          payload.upiPayeeName !== undefined
            ? String(payload.upiPayeeName || "").trim()
            : existing?.upiPayeeName ?? String(tenant.businessName || tenant.companyName || tenant.name || "").trim(),
        autoEnabled:
          payload.autoEnabled !== undefined
            ? Boolean(payload.autoEnabled)
            : Boolean(existing?.autoEnabled),
        milestones: milestones.length ? milestones : [3, 7, 15, 30],
        channels: channels.length ? channels : ["EMAIL"],
        messageTemplate:
          payload.messageTemplate !== undefined
            ? String(payload.messageTemplate || "").trim() ||
              "Dear {{customerName}}, Invoice {{invoiceNumber}} for {{amount}} is overdue by {{daysOverdue}} day(s). Please arrange payment at the earliest. {{upiText}}"
            : existing?.messageTemplate ||
              "Dear {{customerName}}, Invoice {{invoiceNumber}} for {{amount}} is overdue by {{daysOverdue}} day(s). Please arrange payment at the earliest. {{upiText}}",
        razorpay: razorpayUpdate,
        updatedBy: userId,
      },
    },
    { upsert: true, new: true },
  );

  if (payload.razorpay && typeof payload.razorpay === "object") {
    await Tenant.findByIdAndUpdate(tenantId, {
      $set: { "razorpaySettings.enabled": Boolean(razorpayUpdate.enabled) },
    }).catch(() => {});
  }

  return updated;
};

const renderReminderMessage = ({ template, inv, customerName, daysOverdue, upiLink }) => {
  const upiText = upiLink ? `Pay via UPI: ${upiLink}` : "";
  return String(
    template ||
      "Dear {{customerName}}, Invoice {{invoiceNumber}} for {{amount}} is overdue by {{daysOverdue}} day(s). {{upiText}}",
  )
    .replace(/\{\{customerName\}\}/g, customerName)
    .replace(/\{\{invoiceNumber\}\}/g, inv.invoiceNumber)
    .replace(/\{\{amount\}\}/g, formatInr(inv.outstandingAmountPaise))
    .replace(/\{\{daysOverdue\}\}/g, String(daysOverdue))
    .replace(/\{\{upiText\}\}/g, upiText)
    .trim();
};

const sendSingleReminder = async ({
  tenant,
  userId,
  invoiceId,
  channel = "EMAIL",
  customMessage = "",
}) => {
  const { models, tenantId } = getModels(tenant);
  if (!mongoose.isObjectIdOrHexString(invoiceId)) throw createError("Invalid invoice ID");

  const inv = await models.SalesInvoice.findOne({ _id: invoiceId, tenantId, isDeleted: { $ne: true } }).lean();
  if (!inv) throw createError("Sales invoice not found", 404);
  if (inv.outstandingAmountPaise <= 0) throw createError("This invoice has zero outstanding balance");

  const cust = await models.Customer.findOne({ _id: inv.customerId, tenantId })
    .select("customerName email phone")
    .lean();
  const config = await models.PaymentReminderConfig.findOne({ tenantId }).lean();

  const daysOverdue = Math.max(
    1,
    Math.floor((Date.now() - new Date(inv.dueDate).getTime()) / 86400000),
  );
  const customerName = cust?.customerName || inv.customerName;
  const upiLink = buildUpiLink({
    upiId: config?.upiId || tenant.upi || tenant.upiId || "",
    payeeName: config?.upiPayeeName || tenant.businessName || tenant.companyName || tenant.name,
    amountPaise: inv.outstandingAmountPaise,
    invoiceNumber: inv.invoiceNumber,
  });
  const gatewayUrl = inv.paymentLink?.shortUrl || "";
  const effectivePayLink = gatewayUrl || upiLink;

  const bodyText =
    String(customMessage || "").trim() ||
    renderReminderMessage({
      template: config?.messageTemplate,
      inv,
      customerName,
      daysOverdue,
      upiLink: effectivePayLink,
    });

  const ch = String(channel || "EMAIL").toUpperCase();
  const recipient = ch === "WHATSAPP" ? (cust?.phone || inv.customerPhone || "") : (cust?.email || "");

  let status = "SENT";
  let errorMessage = "";

  if (!recipient) {
    status = "SKIPPED";
    errorMessage = ch === "WHATSAPP" ? "Customer mobile number missing" : "Customer email missing";
  } else {
    try {
      if (ch === "EMAIL") {
        await sendMail({
          to: recipient,
          subject: `Payment Reminder: Invoice ${inv.invoiceNumber} (${formatInr(inv.outstandingAmountPaise)} Overdue)`,
          text: bodyText,
          html: `<div style="font-family:sans-serif;line-height:1.6;color:#1e293b">
            <h3>Payment Reminder — ${inv.invoiceNumber}</h3>
            <p>${bodyText}</p>
            <p><strong>Due Date:</strong> ${new Date(inv.dueDate).toLocaleDateString("en-IN")}<br/>
            <strong>Outstanding:</strong> ${formatInr(inv.outstandingAmountPaise)}</p>
            ${upiLink ? `<p><a href="${upiLink}" style="display:inline-block;padding:10px 18px;background:#16a34a;color:#fff;text-decoration:none;border-radius:6px;font-weight:600">Pay via UPI</a></p>` : ""}
          </div>`,
        });
      } else if (ch === "WHATSAPP") {
        const msgSettings = await MessagingSettings.findOne({ tenantId }).lean();
        if (msgSettings?.whatsappEnabled === false) {
          throw new Error("WhatsApp is turned off in Messaging Settings");
        }
        const remRule = resolveModuleRule(msgSettings, "paymentReminder");
        if (!remRule.enabled) {
          throw new Error("WhatsApp payment reminders are disabled in Messaging Settings");
        }
        await sendTenantWhatsAppText({ tenantId, to: recipient, text: bodyText });
      }
    } catch (err) {
      status = "FAILED";
      errorMessage = err?.message || "Delivery failed";
    }
  }

  const log = await models.PaymentReminderLog.create({
    tenantId,
    invoiceId: inv._id,
    invoiceNumber: inv.invoiceNumber,
    customerId: inv.customerId,
    customerName,
    channel: ch === "WHATSAPP" ? "WHATSAPP" : "EMAIL",
    recipient,
    amountPaise: inv.outstandingAmountPaise,
    daysOverdue,
    status,
    errorMessage,
    upiLink,
    sentBy: userId,
    sentAt: new Date(),
  });

  if (status !== "SKIPPED") {
    const msgSettings = await MessagingSettings.findOne({ tenantId }).lean().catch(() => null);
    const channelLower = ch === "WHATSAPP" ? "whatsapp" : "email";
    const isBizWa = ch === "WHATSAPP" && msgSettings?.mode === "business";
    const mode = ch === "EMAIL" ? "business" : isBizWa ? "business" : "business";
    const costPaise =
      status === "SENT"
        ? resolveMessageCostPaise({
            settings: msgSettings,
            channel: channelLower,
            kind: "reminder",
            mode,
          })
        : 0;
    await MessageLog.create({
      tenantId,
      channel: channelLower,
      kind: "reminder",
      mode,
      to: recipient,
      customerName,
      customerCode: inv.customerCode || "",
      invoiceNumber: inv.invoiceNumber,
      status: status === "SENT" ? "sent" : "failed",
      billable: costPaise > 0,
      costPaise,
      billingMonth: getIstMonthKey(),
      error: status === "FAILED" ? errorMessage : undefined,
      createdBy: userId || undefined,
    }).catch(() => {});
  }

  return log;
};

const runAutoReminders = async ({ tenant, userId, forceAll = false }) => {
  const { models, tenantId } = getModels(tenant);
  const { config, overdueInvoices } = await getOverdueDashboard({ tenant });
  const channels = config?.channels?.length ? config.channels : ["EMAIL"];
  const milestones = new Set((config?.milestones || [3, 7, 15, 30]).map(Number));
  const cutoff24h = new Date(Date.now() - 24 * 3600 * 1000);

  let sent = 0;
  let failed = 0;
  let skipped = 0;

  for (const inv of overdueInvoices) {
    if (!forceAll && milestones.size > 0 && !milestones.has(inv.daysOverdue) && inv.daysOverdue < 30) {
      continue;
    }
    const recent = await models.PaymentReminderLog.findOne({
      tenantId,
      invoiceId: inv._id,
      status: "SENT",
      sentAt: { $gte: cutoff24h },
    }).lean();
    if (recent) {
      skipped += 1;
      continue;
    }
    for (const ch of channels) {
      const log = await sendSingleReminder({ tenant, userId, invoiceId: inv._id, channel: ch });
      if (log.status === "SENT") sent += 1;
      else if (log.status === "FAILED") failed += 1;
      else skipped += 1;
    }
  }

  return { checked: overdueInvoices.length, sent, failed, skipped };
};

module.exports = {
  getOverdueDashboard,
  saveConfig,
  sendSingleReminder,
  runAutoReminders,
};
