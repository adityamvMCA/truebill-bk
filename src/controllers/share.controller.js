// src/controllers/share.controller.js

const mongoose = require("mongoose");

const MessageLog = require("../models/MessageLog");
const MessageTemplate = require("../models/MessageTemplate");
const MessagingSettings = require("../models/MessagingSettings");

const wa = require("../services/whatsapp");
const { sendMail } = require("../services/mailer");

const { buildInvoicePdf, buildSamplePdf } = require("../services/invoicePdf");
const { renderDocumentPdf } = require("../services/documents/pdfRenderer.service");
const { registry } = require("../services/documents/registry");
const { enrichParty } = require("../services/documents/documentHelpers");
const { shareDocumentOnWhatsApp } = require("../services/documents/documentShare.service");
const {
  WHATSAPP_MODULE_CATALOG,
  buildAllModuleRules,
  getDefaultTemplateName,
} = require("../services/documents/whatsappModuleCatalog");
const {
  resolveMessageCostPaise,
  getIstMonthKey,
  getMonthBoundsIst,
  getTenantMessagingBillingSummary,
} = require("../services/messaging/messagingBilling.service");

const T = require("../services/templateRender");

// Invoices live in per-tenant databases, NOT the default connection.
const { getReadyTenantConnection } = require("../tenancy/tenantConnectionManager");
const { getTenantAccountingModels } = require("../tenancy/tenantAccountingModels");

/* ================================================================
   HELPERS
================================================================ */

const fail = (http, message) => Object.assign(new Error(message), { http });

const wrap = (fn) => async (req, res, next) => {
  try {
    await fn(req, res, next);
  } catch (error) {
    console.error("Share controller error:", error);

    if (res.headersSent) {
      return next(error);
    }

    return res.status(error.http || error.statusCode || 500).json({
      success: false,
      message: error.message || "Server error",
    });
  }
};

const isObjectId = (value) => mongoose.Types.ObjectId.isValid(String(value));

const toObjectId = (value) => new mongoose.Types.ObjectId(String(value));

/**
 * Resolve the tenant for this request.
 *
 * resolveTenant middleware sets req.tenant (works for both tenant users
 * and platform users who selected a tenant). Prefer it, and verify it
 * against the token tenant for tenant users.
 */
const getTenantId = (req) => {
  const authTenantId = req.user?.tenantId;
  const resolvedTenantId = req.tenant?._id ?? req.tenant?.id ?? req.tenantId;

  const tenantId =
    resolvedTenantId ||
    authTenantId ||
    req.headers?.["x-tenant-id"] ||
    req.headers?.["x-selected-tenant-id"] ||
    req.query?.tenantId;

  if (!tenantId) {
    throw fail(400, "Tenant context is missing");
  }

  if (!isObjectId(tenantId)) {
    throw fail(400, "Invalid tenant ID");
  }

  return toObjectId(tenantId);
};

/**
 * Get the SalesInvoice model bound to the tenant's own connection.
 */
const getTenantModels = (req) => {
  if (!req.tenant) {
    throw fail(
      400,
      "Tenant context is missing. Ensure resolveTenant runs on /api/share.",
    );
  }
  const connection = getReadyTenantConnection(req.tenant);
  const models = getTenantAccountingModels(connection);
  if (!models?.SalesInvoice || models.SalesInvoice.db !== connection) {
    throw fail(500, "Tenant models are unavailable");
  }
  return models;
};

const DOC_TYPE_ALIASES = {
  SALES_INVOICE: "invoice",
  INVOICE: "invoice",
  EWAY: "eway",
  EWAY_BILL: "eway",
  DELIVERY_NOTE: "delivery",
  DELIVERY: "delivery",
  SALES_ORDER: "salesOrder",
  SALES_QUOTATION: "salesQuotation",
  SALES_RETURN: "salesReturn",
  PURCHASE_BILL: "purchaseBill",
  PURCHASE_ORDER: "purchaseOrder",
  PURCHASE_RETURN: "purchaseReturn",
  GOODS_RECEIPT: "goodsReceipt",
  GRN: "goodsReceipt",
  PURCHASE_REQUISITION: "purchaseRequisition",
  PURCHASE_RFQ: "purchaseRfq",
  SUPPLIER_QUOTATION: "supplierQuotation",
  CUSTOMER_RECEIPT: "customerReceipt",
  SUPPLIER_PAYMENT: "supplierPayment",
  ACCOUNTING_NOTE: "accountingNote",
  NOTE: "accountingNote",
  CREDIT_NOTE: "accountingNote",
  DEBIT_NOTE: "accountingNote",
  EXPENSE: "expense",
};

const DOC_LABELS = {
  invoice: "Invoice",
  eway: "E-Way Bill",
  delivery: "Delivery Note",
  purchaseBill: "Purchase Bill",
  purchaseReturn: "Debit Note",
  salesReturn: "Credit Note",
  goodsReceipt: "Goods Receipt Note",
  salesOrder: "Sales Order",
  salesQuotation: "Sales Quotation",
  purchaseOrder: "Purchase Order",
  customerReceipt: "Customer Receipt",
  supplierPayment: "Supplier Payment",
  accountingNote: "Credit / Debit Note",
  expense: "Expense Voucher",
  purchaseRequisition: "Purchase Requisition",
  purchaseRfq: "Purchase RFQ",
  supplierQuotation: "Supplier Quotation",
};

const normalizeRequestedDocType = (rawType, numberHint = "") => {
  if (rawType) {
    const clean = String(rawType).trim();
    if (registry[clean]) return clean;
    const mapped = DOC_TYPE_ALIASES[clean.toUpperCase()];
    if (mapped && registry[mapped]) return mapped;
  }
  const upper = String(numberHint || "").trim().toUpperCase();
  if (upper.startsWith("DN")) return "delivery";
  if (upper.startsWith("SO")) return "salesOrder";
  if (upper.startsWith("SQ")) return "salesQuotation";
  if (upper.startsWith("SR")) return "salesReturn";
  if (upper.startsWith("PO")) return "purchaseOrder";
  if (upper.startsWith("PRQ") || upper.startsWith("REQ")) return "purchaseRequisition";
  if (upper.startsWith("RFQ")) return "purchaseRfq";
  if (upper.startsWith("GRN")) return "goodsReceipt";
  if (upper.startsWith("CR")) return "customerReceipt";
  if (upper.startsWith("SP")) return "supplierPayment";
  if (upper.startsWith("EXP")) return "expense";
  return null;
};

const getSalesInvoiceModel = (req) => getTenantModels(req).SalesInvoice;

const getPurchaseBillModel = (req) => {
  try {
    return getTenantModels(req)?.PurchaseBill || null;
  } catch {
    return null;
  }
};

const getUserId = (req) => {
  const userId = req.user?.userId || req.user?._id || req.user?.id;

  if (!userId || !isObjectId(userId)) {
    return undefined;
  }

  return toObjectId(userId);
};

const getSettings = async (tenantId) => {
  let settings = await MessagingSettings.findOne({ tenantId });

  if (!settings) {
    settings = await MessagingSettings.create({ tenantId });
  }

  return settings;
};

const estimateCostPaise = (settings, channel, kind) => {
  if (settings.mode !== "business") {
    return 0;
  }

  // Assumes configured rates are in rupees.
  return Math.round(Number(settings.rates?.[channel]?.[kind] || 0) * 100);
};

const periodRange = (key) => {
  const now = new Date();

  if (key === "today") {
    return {
      $gte: new Date(now.getFullYear(), now.getMonth(), now.getDate()),
    };
  }

  if (key === "7d") {
    return { $gte: new Date(now.getTime() - 7 * 86400000) };
  }

  if (key === "30d") {
    return { $gte: new Date(now.getTime() - 30 * 86400000) };
  }

  if (key === "this_month") {
    const { periodStart: start, periodEnd: end } = getMonthBoundsIst(getIstMonthKey(now));
    return { $gte: start, $lte: end };
  }

  if (key === "last_month") {
    const currentKey = getIstMonthKey(now);
    const [y, m] = currentKey.split("-").map(Number);
    const prevDate = new Date(Date.UTC(y, m - 2, 15));
    const prevKey = `${prevDate.getUTCFullYear()}-${String(prevDate.getUTCMonth() + 1).padStart(2, "0")}`;
    const { periodStart: start, periodEnd: end } = getMonthBoundsIst(prevKey);
    return { $gte: start, $lte: end };
  }

  return null;
};

const escapeRegex = (value) =>
  String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const normalizeInvoiceNumber = (value) =>
  String(value || "")
    .trim()
    .toUpperCase();

/**
 * Find an invoice inside the tenant's own database.
 *
 * 1. Try invoiceId.
 * 2. If that misses and an invoiceNumber was sent, fall back to
 *    invoiceNumber, so a stale id does not block sending.
 */
const PROBE_MODELS = [
  { docType: "invoice", modelKey: "SalesInvoice", numberField: "invoiceNumber", partyKind: "customer" },
  { docType: "purchaseBill", modelKey: "PurchaseBill", numberField: "billNumber", extraFields: ["supplierInvoiceNumber"], partyKind: "supplier" },
  { docType: "salesOrder", modelKey: "SalesOrder", numberField: "orderNumber", partyKind: "customer" },
  { docType: "delivery", modelKey: "DeliveryNote", numberField: "deliveryNoteNumber", partyKind: "customer" },
  { docType: "salesQuotation", modelKey: "SalesQuotation", numberField: "quotationNumber", partyKind: "customer", sort: { revision: -1 } },
  { docType: "salesReturn", modelKey: "SalesReturn", numberField: "returnNumber", partyKind: "customer" },
  { docType: "purchaseOrder", modelKey: "PurchaseOrder", numberField: "orderNumber", partyKind: "supplier" },
  { docType: "purchaseReturn", modelKey: "PurchaseReturn", numberField: "returnNumber", partyKind: "supplier" },
  { docType: "goodsReceipt", modelKey: "GoodsReceipt", numberField: "receiptNumber", partyKind: "supplier" },
  { docType: "customerReceipt", modelKey: "CustomerReceipt", numberField: "receiptNumber", partyKind: "customer" },
  { docType: "supplierPayment", modelKey: "SupplierPayment", numberField: "paymentNumber", partyKind: "supplier" },
  { docType: "accountingNote", modelKey: "AccountingNote", numberField: "noteNumber", partyKind: "party" },
  { docType: "expense", modelKey: "Expense", numberField: "expenseNumber", partyKind: "supplierOptional" },
  { docType: "supplierQuotation", modelKey: "SupplierQuotation", numberField: "quotationNumber", partyKind: "supplier" },
  { docType: "purchaseRfq", modelKey: "PurchaseRfq", numberField: "rfqNumber", partyKind: "none" },
  { docType: "purchaseRequisition", modelKey: "PurchaseRequisition", numberField: "requisitionNumber", partyKind: "none" },
];

const normalizeSharedDoc = (doc, resolvedDocType, resolvedRef) => {
  if (!doc) return doc;
  const normalized = { ...doc };
  normalized.resolvedDocType = resolvedDocType;
  normalized.resolvedRef = String(resolvedRef || "");
  normalized.isPurchaseBill = resolvedDocType === "purchaseBill";
  normalized.isSalesInvoice = resolvedDocType === "invoice";

  normalized.invoiceNumber = normalized.resolvedRef || normalized.invoiceNumber || normalized.billNumber || "";
  normalized.customerName =
    normalized.customerName ||
    normalized.supplierName ||
    normalized.vendorName ||
    normalized.partyName ||
    normalized.payeeName ||
    "Party";
  normalized.customerCode = normalized.customerCode || normalized.supplierCode || "";
  normalized.customerPhone = normalized.customerPhone || normalized.supplierPhone || normalized.partyPhone || normalized.contactPhone || normalized.phone || null;
  normalized.customerEmail = normalized.customerEmail || normalized.supplierEmail || normalized.partyEmail || normalized.email || null;
  normalized.billingAddress =
    normalized.billingAddress || normalized.supplierAddress || normalized.partyAddress || normalized.deliveryAddress || null;
  normalized.shippingAddress = normalized.shippingAddress || normalized.billingAddress || null;
  normalized.invoiceDate =
    normalized.invoiceDate ||
    normalized.billDate ||
    normalized.deliveryDate ||
    normalized.orderDate ||
    normalized.quotationDate ||
    normalized.returnDate ||
    normalized.receiptDate ||
    normalized.paymentDate ||
    normalized.noteDate ||
    normalized.expenseDate ||
    normalized.rfqDate ||
    normalized.requisitionDate ||
    normalized.createdAt;

  if (normalized.totalAmountPaise === undefined) {
    if (normalized.amountPaise !== undefined) {
      normalized.totalAmountPaise = normalized.amountPaise;
    } else if (normalized.totalAmount !== undefined) {
      normalized.totalAmountPaise = Math.round(Number(normalized.totalAmount) * 100);
    }
  }
  if (normalized.outstandingAmountPaise === undefined && normalized.balanceAmount !== undefined) {
    normalized.outstandingAmountPaise = Math.round(Number(normalized.balanceAmount) * 100);
  }
  return normalized;
};

const findInvoiceForShare = async ({
  models,
  SalesInvoice,
  PurchaseBill,
  tenantId,
  invoiceId,
  invoiceNumber,
  docType: requestedDocType,
}) => {
  const number = normalizeInvoiceNumber(invoiceNumber);

  if (!invoiceId && !number) {
    throw fail(400, "Document ID or document number is required");
  }

  if (invoiceId && !isObjectId(invoiceId)) {
    throw fail(400, "Invalid document ID");
  }

  const effectiveModels = models || { SalesInvoice, PurchaseBill };
  const resolvedHint = normalizeRequestedDocType(requestedDocType, number);

  if (resolvedHint && registry[resolvedHint]) {
    const handler = registry[resolvedHint];
    const refCandidates = [number, invoiceId].filter(Boolean);
    for (const candidate of refCandidates) {
      try {
        const loaded = await handler.load({
          models: effectiveModels,
          tenantId,
          ref: String(candidate),
        });
        if (loaded) {
          const refNum = handler.number ? handler.number(loaded) : number || String(loaded._id);
          return normalizeSharedDoc(loaded, resolvedHint, refNum);
        }
      } catch (err) {
        if (err?.statusCode !== 404) throw err;
      }
    }
  }

  // Generic probe across all models when explicit docType was not sent or missed
  const orderedProbes = resolvedHint
    ? [
        ...PROBE_MODELS.filter((p) => p.docType === resolvedHint),
        ...PROBE_MODELS.filter((p) => p.docType !== resolvedHint),
      ]
    : PROBE_MODELS;

  for (const probe of orderedProbes) {
    const Model = effectiveModels[probe.modelKey];
    if (!Model) continue;

    let doc = null;
    if (invoiceId) {
      let q = Model.findOne({ _id: toObjectId(invoiceId), tenantId, isDeleted: { $ne: true } });
      if (probe.sort) q = q.sort(probe.sort);
      doc = await q.lean();
    }
    if (!doc && number) {
      const orClauses = [
        { [probe.numberField]: number },
        { [probe.numberField]: String(invoiceNumber || "").trim() },
      ];
      for (const extra of probe.extraFields || []) {
        orClauses.push({ [extra]: number }, { [extra]: String(invoiceNumber || "").trim() });
      }
      let q = Model.findOne({ tenantId, $or: orClauses, isDeleted: { $ne: true } });
      if (probe.sort) q = q.sort(probe.sort);
      doc = await q.lean();
    }

    if (doc) {
      await enrichParty(effectiveModels, tenantId, doc, probe.partyKind);
      const refNum = doc[probe.numberField] || number || String(doc._id);
      return normalizeSharedDoc(doc, probe.docType, refNum);
    }
  }

  console.warn("Share: document not found", {
    tenantId: String(tenantId),
    docType: requestedDocType || undefined,
    invoiceId: invoiceId ? String(invoiceId) : undefined,
    invoiceNumber: number || undefined,
  });

  throw fail(404, "Document not found for the selected tenant.");
};

/* ================================================================
   SEND EMAIL / WHATSAPP
================================================================ */

exports.send = wrap(async (req, res) => {
  const tenantId = getTenantId(req);
  const userId = getUserId(req);
  const tenantModels = getTenantModels(req);
  const {
    invoiceId,
    invoiceNumber,
    deliveryNoteId,
    deliveryNoteNumber,
    docType,
    documentType,
    channel,
    kind,
    to,
    subject,
    message,
    templateId,
  } = req.body || {};

  const docId = invoiceId || deliveryNoteId;
  const docNumber = invoiceNumber || deliveryNoteNumber;

  /* ---------- VALIDATION ---------- */

  if (!["whatsapp", "email"].includes(channel)) {
    throw fail(400, "Invalid channel. Use whatsapp or email.");
  }

  if (!["invoice", "reminder", "message"].includes(kind)) {
    throw fail(400, "Invalid message kind.");
  }

  if (!to || !String(to).trim()) {
    throw fail(400, "Recipient is required");
  }

  if (!docId && !docNumber) {
    throw fail(400, "Document ID or number is required");
  }

  if (
    channel === "email" &&
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(to).trim())
  ) {
    throw fail(400, "Enter a valid recipient email address");
  }

  /* ---------- FETCH DOCUMENT ---------- */

  const invoice = await findInvoiceForShare({
    models: tenantModels,
    SalesInvoice: tenantModels.SalesInvoice,
    PurchaseBill: tenantModels.PurchaseBill,
    tenantId,
    invoiceId: docId,
    invoiceNumber: docNumber,
    docType: docType || documentType,
  });

  if (invoice.status === "CANCELLED") {
    throw fail(400, "Cancelled document cannot be shared");
  }

  const resolvedDocType = invoice.resolvedDocType || (invoice.isPurchaseBill ? "purchaseBill" : "invoice");
  const resolvedRef = invoice.resolvedRef || invoice.invoiceNumber;

  if (
    kind === "reminder" &&
    resolvedDocType === "invoice" &&
    (invoice.status !== "POSTED" || invoice.paymentStatus === "PAID" || invoice.paymentStatus === "SETTLED")
  ) {
    throw fail(400, "Reminders are only for posted, unpaid invoices");
  }

  /* ---------- SETTINGS ---------- */

  const settings = await getSettings(tenantId);

  if (channel === "whatsapp" && settings.mode === "business") {
    let customTemplateOverride = null;
    if (templateId && templateId !== "default_sales_invoice_bill_truebill") {
      if (!isObjectId(templateId)) throw fail(400, "Invalid template ID");
      const customTpl = await MessageTemplate.findOne({
        _id: templateId,
        tenantId,
        channel: "whatsapp",
        isDeleted: false,
      }).lean();
      if (!customTpl) throw fail(404, "Template not found");
      if (customTpl.status !== "APPROVED") {
        throw fail(400, `Template is ${customTpl.status}. Only approved templates can be sent.`);
      }
      customTemplateOverride = {
        name: customTpl.name,
        language: customTpl.language || "en",
        variableKeys: customTpl.variableKeys || [],
        headerType:
          customTpl.attachPdf || customTpl.name?.includes("pdf")
            ? "document"
            : customTpl.hasImageHeader || customTpl.name?.endsWith("_truebill")
              ? "image"
              : "none",
        hasUrlButton:
          customTpl.hasUrlButton === true ||
          ((customTpl.name === "sales_invoice_bill_truebill" ||
            customTpl.name?.endsWith("_truebill")) &&
            customTpl.name !== "sales_order_bill_truebill"),
      };
    }

    const waResult = await shareDocumentOnWhatsApp({
      tenant: req.tenant,
      userId,
      docType: resolvedDocType,
      ref: resolvedRef,
      phone: String(to).trim(),
      force: true,
      isAuto: false,
      templateOverride: customTemplateOverride,
    });

    return res.json({
      success: true,
      message: "WhatsApp message accepted by provider",
      data: {
        status: "sent",
        providerMessageId: waResult.messageId,
        invoiceId: invoice._id,
        invoiceNumber: resolvedRef,
        attachment: true,
      },
    });
  }

  /* ---------- TEMPLATE ---------- */

  let template = null;
  const defaultSalesInvoiceTemplateName =
    process.env.WHATSAPP_SALES_INVOICE_TEMPLATE || "sales_invoice_bill_truebill";

  if (templateId) {
    if (templateId === "default_sales_invoice_bill_truebill") {
      template = {
        _id: "default_sales_invoice_bill_truebill",
        name: defaultSalesInvoiceTemplateName,
        label: "Sales Invoice (sales_invoice_bill_truebill)",
        channel: "whatsapp",
        kind: "invoice",
        language: "en",
        status: "APPROVED",
        attachPdf: true,
        variableKeys: [
          "customerName",
          "invoiceNumber",
          "totalAmount",
          "viewUrl",
          "companyName",
        ],
      };
    } else {
      if (!isObjectId(templateId)) {
        throw fail(400, "Invalid template ID");
      }

      template = await MessageTemplate.findOne({
        _id: templateId,
        tenantId,
        channel,
        isDeleted: false,
      }).lean();

      if (!template) {
        throw fail(404, "Template not found");
      }
    }
  } else if (channel === "whatsapp" && kind === "invoice") {
    template = {
      _id: "default_sales_invoice_bill_truebill",
      name: defaultSalesInvoiceTemplateName,
      label: "Sales Invoice (sales_invoice_bill_truebill)",
      channel: "whatsapp",
      kind: "invoice",
      language: "en",
      status: "APPROVED",
      attachPdf: true,
      variableKeys: [
        "customerName",
        "invoiceNumber",
        "totalAmount",
        "viewUrl",
        "companyName",
      ],
    };
  }

  if (template && channel === "whatsapp" && template.status !== "APPROVED") {
    throw fail(
      400,
      `Template is ${template.status}. Only approved templates can be sent.`,
    );
  }

  /* ---------- CREATE MESSAGE LOG ---------- */

  const log = await MessageLog.create({
    tenantId,
    invoiceId: invoice._id,
    invoiceNumber: invoice.invoiceNumber,
    customerCode: invoice.customerCode,
    customerName: invoice.customerName,
    channel,
    kind,
    to: String(to).trim(),
    subject: subject || undefined,

    // Email is sent through backend SMTP.
    mode: channel === "email" ? "business" : settings.mode,

    templateName: template?.name,
    sentBy: userId,

    status: "queued",
    costPaise: 0,
    billable: false,
  });

  try {
    /* ---------- TEMPLATE VARIABLES ---------- */

    const values = T.buildValues(invoice, req.tenant);

    /* ---------- GENERATE PDF ---------- */

    const wantsPdf =
      req.body?.attachInvoicePdf === true ||
      req.body?.attachDeliveryPdf === true ||
      Boolean(template?.attachPdf) ||
      (kind === "invoice" &&
        req.body?.attachInvoicePdf !== false &&
        req.body?.attachDeliveryPdf !== false &&
        template?.name?.includes("pdf"));

    let pdf = null;
    if (wantsPdf) {
      try {
        pdf = await renderDocumentPdf({
          tenantId,
          docType: resolvedDocType,
          ref: resolvedRef,
        });
      } catch (renderErr) {
        console.warn(
          "Share: renderDocumentPdf failed, using pdfkit fallback:",
          renderErr?.message || renderErr,
        );
        pdf = await buildInvoicePdf(invoice, req.tenant);
      }
    }

    if (wantsPdf && !pdf) {
      throw new Error("Document PDF generation failed");
    }

    const docLabel = DOC_LABELS[resolvedDocType] || "Document";
    const filename = `${resolvedRef}.pdf`;

    let providerId;

    if (channel === "email") {
      /* ============================================================
         EMAIL SENDING - GMAIL SMTP
      ============================================================ */

      if (!process.env.MAIL_EMAIL || !process.env.MAIL_PASSWORD) {
        throw new Error("Email service is not configured on the server");
      }

      const companyName =
        req.tenant?.businessName ||
        req.tenant?.companyName ||
        req.tenant?.name ||
        values.companyName ||
        "TrustIQ";

      const renderedSubject = template?.subject
        ? T.renderNamed(template.subject, values)
        : subject || `${docLabel} ${resolvedRef} from ${companyName}`;

      const renderedText = template
        ? T.renderNamed(template.body, values)
        : message || `Please find attached ${docLabel.toLowerCase()} ${resolvedRef}.`;

      providerId = await sendMail({
        to: String(to).trim(),
        subject: renderedSubject,
        text: renderedText,
        attachments: pdf
          ? [
              {
                filename,
                content: pdf,
                contentType: "application/pdf",
              },
            ]
          : [],
      });

      // SMTP accepted the message. This does not guarantee inbox delivery.
      log.status = "sent";
      log.billable = false;
      log.costPaise = 0;
      log.billingMonth = getIstMonthKey();
    } else {
      /* ============================================================
         WHATSAPP SENDING
      ============================================================ */

      const isDocTemplate = Boolean(
        template?.name?.includes("pdf") || template?.attachPdf
      );
      const mediaId =
        pdf && (isDocTemplate || (!template && req.body?.attachInvoicePdf === true))
          ? await wa.uploadMedia(pdf, filename)
          : undefined;

      if (template) {
        providerId = await wa.sendTemplate({
          to,
          name: template.name,
          language: template.language,
          mediaId,
          filename,
          params: (template.variableKeys || []).map(
            (key) => values[key] ?? "",
          ),
        });
      } else if (mediaId) {
        providerId = await wa.sendDocument({
          to,
          mediaId,
          filename,
          caption: message || "",
        });
      } else {
        providerId = await wa.sendText({
          to,
          text: message || "",
        });
      }

      const costPaise = resolveMessageCostPaise({
        settings,
        channel,
        kind,
        mode: settings.mode,
      });
      log.status = "sent";
      log.billable = settings.mode === "business" && costPaise > 0;
      log.costPaise = costPaise;
      log.billingMonth = getIstMonthKey();
    }

    /* ---------- SAVE MESSAGE STATUS ---------- */

    log.providerMessageId = providerId || undefined;

    await log.save();

    return res.json({
      success: true,
      message:
        channel === "email"
          ? "Email accepted by SMTP service"
          : "WhatsApp message accepted by provider",
      data: {
        id: log._id,
        status: log.status,
        providerMessageId: log.providerMessageId,
        invoiceId: invoice._id,
        invoiceNumber: invoice.invoiceNumber,
        attachment: Boolean(pdf),
      },
    });
  } catch (error) {
    log.status = "failed";
    log.error = error.message;
    log.billable = false;
    log.costPaise = 0;

    await log.save();

    const hint =
      error.code === 131047
        ? "Customer has not messaged in 24 hours. Use an approved WhatsApp template."
        : error.message || "Unable to send message";

    throw fail(error.status === 401 ? 502 : 400, hint);
  }
});

/* ================================================================
   STATISTICS
================================================================ */

exports.stats = wrap(async (req, res) => {
  const tenantId = getTenantId(req);
  const range = periodRange(req.query.period || "30d");

  const match = {
    tenantId,
    ...(range ? { createdAt: range } : {}),
  };

  const rows = await MessageLog.aggregate([
    { $match: match },
    {
      $group: {
        _id: {
          channel: "$channel",
          kind: "$kind",
          status: "$status",
          mode: "$mode",
        },
        count: { $sum: 1 },
        cost: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $ne: ["$status", "failed"] },
                  { $eq: ["$mode", "business"] },
                  { $gt: [{ $ifNull: ["$costPaise", 0] }, 0] },
                ],
              },
              { $ifNull: ["$costPaise", 0] },
              0,
            ],
          },
        },
      },
    },
  ]);

  const out = {
    total: 0,
    whatsapp: 0,
    email: 0,
    failed: 0,
    delivered: 0,
    read: 0,
    businessCount: 0,
    manualCount: 0,
    spendPaise: 0,
    breakdown: {},
  };

  for (const { _id: key, count, cost } of rows) {
    if (key.status === "failed") {
      out.failed += count;
      continue;
    }

    out.total += count;

    if (key.channel === "whatsapp" || key.channel === "email") {
      out[key.channel] += count;
    }

    if (key.status === "delivered") {
      out.delivered += count;
    }

    if (key.status === "read") {
      out.read += count;
      out.delivered += count;
    }

    if (key.mode === "business") {
      out.businessCount += count;
    } else {
      out.manualCount += count;
    }

    out.spendPaise += cost;

    const breakdownKey = `${key.channel}:${key.kind}`;

    if (!out.breakdown[breakdownKey]) {
      out.breakdown[breakdownKey] = {
        channel: key.channel,
        kind: key.kind,
        count: 0,
        costPaise: 0,
      };
    }

    out.breakdown[breakdownKey].count += count;
    out.breakdown[breakdownKey].costPaise += cost;
  }

  out.averagePaise = out.businessCount
    ? Math.round(out.spendPaise / out.businessCount)
    : 0;

  out.breakdown = Object.values(out.breakdown).sort(
    (a, b) => b.count - a.count,
  );

  const messagingBilling = await getTenantMessagingBillingSummary(tenantId).catch(
    () => null,
  );

  return res.json({ success: true, data: out, messagingBilling });
});

/* ================================================================
   MESSAGE LOGS
================================================================ */

exports.logManual = wrap(async (req, res) => {
  const tenantId = getTenantId(req);
  const userId = getUserId(req);
  const {
    channel = "whatsapp",
    kind = "invoice",
    to = "",
    customerName = "",
    customerCode = "",
    invoiceNumber = "",
    status = "sent",
  } = req.body || {};

  const entry = await MessageLog.create({
    tenantId,
    channel: channel === "email" ? "email" : "whatsapp",
    kind: ["invoice", "reminder", "message"].includes(kind) ? kind : "message",
    mode: "manual",
    to: String(to || "").trim(),
    customerName: String(customerName || "").trim(),
    customerCode: String(customerCode || "").trim(),
    invoiceNumber: String(invoiceNumber || "").trim(),
    status: status === "failed" ? "failed" : "sent",
    billable: false,
    costPaise: 0,
    billingMonth: getIstMonthKey(),
    createdBy: userId,
  });

  return res.status(201).json({ success: true, data: entry });
});

exports.logs = wrap(async (req, res) => {
  const tenantId = getTenantId(req);

  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
  const range = periodRange(req.query.period || "30d");

  const filter = {
    tenantId,
    ...(range ? { createdAt: range } : {}),
  };

  if (req.query.search) {
    const rx = new RegExp(escapeRegex(req.query.search), "i");

    filter.$or = [
      { customerName: rx },
      { customerCode: rx },
      { invoiceNumber: rx },
      { to: rx },
    ];
  }

  const [data, total] = await Promise.all([
    MessageLog.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),

    MessageLog.countDocuments(filter),
  ]);

  return res.json({
    success: true,
    data,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  });
});

/* ================================================================
   SETTINGS
================================================================ */

exports.getSettings = wrap(async (req, res) => {
  const tenantId = getTenantId(req);
  const settings = await getSettings(tenantId);
  const obj = typeof settings.toObject === "function" ? settings.toObject() : settings;
  const { accessToken, ...safeWhatsapp } = obj?.whatsapp || {};
  const useDefaultNumber = Boolean(obj?.useDefaultNumber || obj?.provider === "truebill_default");

  return res.json({
    success: true,
    data: {
      ...obj,
      useDefaultNumber,
      provider: useDefaultNumber ? "truebill_default" : obj?.provider || "meta",
      whatsapp: { ...safeWhatsapp, hasToken: Boolean(accessToken) },
      whatsappEnabled: obj?.whatsappEnabled !== false,
      moduleRules: buildAllModuleRules(obj),
      catalog: WHATSAPP_MODULE_CATALOG,
    },
  });
});

exports.saveSettings = wrap(async (req, res) => {
  const tenantId = getTenantId(req);

  const { mode, provider, businessNumber, rates, whatsappEnabled, moduleRules } = req.body || {};

  const settings = await getSettings(tenantId);

  if (mode !== undefined) {
    if (!["business", "manual"].includes(mode)) {
      throw fail(400, "Invalid messaging mode");
    }

    settings.mode = mode;
  }

  if (provider !== undefined) {
    settings.provider = provider;
  }

  if (businessNumber !== undefined) {
    settings.businessNumber = businessNumber;
  }

  if (whatsappEnabled !== undefined) {
    settings.whatsappEnabled = Boolean(whatsappEnabled);
  }

  if (rates !== undefined) {
    settings.rates = rates;
  }

  if (moduleRules && typeof moduleRules === "object") {
    if (!settings.moduleRules) settings.moduleRules = new Map();
    for (const item of WHATSAPP_MODULE_CATALOG) {
      const incoming = moduleRules[item.key];
      if (!incoming || typeof incoming !== "object") continue;
      settings.moduleRules.set(item.key, {
        enabled: incoming.enabled !== false,
        autoSend: Boolean(incoming.autoSend),
        templateName: String(incoming.templateName || "").trim() || getDefaultTemplateName(),
        headerType: ["image", "document", "none"].includes(incoming.headerType)
          ? incoming.headerType
          : "image",
        language: String(incoming.language || "").trim() || "en",
      });
    }
  }

  await settings.save();

  const obj = typeof settings.toObject === "function" ? settings.toObject() : settings;
  const { accessToken, ...safeWhatsapp } = obj?.whatsapp || {};
  const useDefaultNumber = Boolean(obj?.useDefaultNumber || obj?.provider === "truebill_default");

  return res.json({
    success: true,
    data: {
      ...obj,
      useDefaultNumber,
      provider: useDefaultNumber ? "truebill_default" : obj?.provider || "meta",
      whatsapp: { ...safeWhatsapp, hasToken: Boolean(accessToken) },
      whatsappEnabled: obj?.whatsappEnabled !== false,
      moduleRules: buildAllModuleRules(obj),
      catalog: WHATSAPP_MODULE_CATALOG,
    },
  });
});

/* ================================================================
   LIST TEMPLATES
================================================================ */

exports.listTemplates = wrap(async (req, res) => {
  const tenantId = getTenantId(req);

  const filter = { tenantId, isDeleted: false };

  if (req.query.channel) {
    filter.channel = req.query.channel;
  }

  if (req.query.kind) {
    filter.kind = req.query.kind;
  }

  const data = await MessageTemplate.find(filter)
    .sort({ createdAt: -1 })
    .lean();

  const defaultSalesInvoiceTemplateName =
    process.env.WHATSAPP_SALES_INVOICE_TEMPLATE || "sales_invoice_bill_truebill";

  const hasSalesInvoiceTemplate = data.some(
    (t) =>
      t.channel === "whatsapp" &&
      t.name === defaultSalesInvoiceTemplateName,
  );

  if (
    !hasSalesInvoiceTemplate &&
    (!req.query.channel || req.query.channel === "whatsapp")
  ) {
    const requestedKind = req.query.kind || "invoice";
    data.unshift({
      _id: "default_sales_invoice_bill_truebill",
      label: "TrueBill Standard Visual Template (sales_invoice_bill_truebill)",
      name: defaultSalesInvoiceTemplateName,
      channel: "whatsapp",
      kind: requestedKind,
      language: "en",
      category: "UTILITY",
      status: "APPROVED",
      attachPdf: false,
      hasImageHeader: true,
      hasUrlButton: true,
      body: "Hi {{customerName}},\nDetails of your Sale Invoice from {{invoiceNumber}}:\nInvoice Amount: ₹{{amountNumber}}\nThank you for doing business with us,\n{{companyName}}\nContact: {{contact}}\nThank you.",
      variableKeys: [
        "customerName",
        "invoiceNumber",
        "amountNumber",
        "companyName",
        "contact",
      ],
    });
  }

  return res.json({
    success: true,
    data,
    variables: Object.keys(T.VARIABLES),
  });
});

/* ================================================================
   CREATE TEMPLATE
================================================================ */

exports.createTemplate = wrap(async (req, res) => {
  const tenantId = getTenantId(req);

  const {
    label,
    channel,
    kind,
    body,
    subject,
    language = "en",
    category = "UTILITY",
    attachPdf = false,
  } = req.body || {};

  if (!label || !body) {
    throw fail(400, "Template name and message body are required");
  }

  if (!["whatsapp", "email"].includes(channel)) {
    throw fail(400, "Invalid channel");
  }

  if (!["invoice", "reminder", "message"].includes(kind)) {
    throw fail(400, "Invalid template kind");
  }

  const variableKeys = T.keysIn(body);

  const unknown = variableKeys.filter((key) => !T.VARIABLES[key]);

  if (unknown.length) {
    throw fail(400, `Unknown variables: ${unknown.join(", ")}`);
  }

  const name = String(label)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 60);

  if (!name) {
    throw fail(400, "Template name is invalid");
  }

  const doc = {
    tenantId,
    label,
    name,
    channel,
    kind,
    language,
    category,
    subject,
    body,
    variableKeys,
    attachPdf: Boolean(attachPdf),
    status: channel === "email" ? "APPROVED" : "DRAFT",
    isDeleted: false,
  };

  if (channel === "whatsapp") {
    if (/^\s*{{/.test(body) || /}}\s*$/.test(body)) {
      throw fail(
        400,
        "A WhatsApp template cannot start or end with a variable. Add text around it.",
      );
    }

    const headerHandle = attachPdf
      ? await wa.uploadSampleHandle(await buildSamplePdf())
      : undefined;

    const result = await wa.createTemplate({
      name,
      category,
      language,
      bodyText: T.toPositional(body, variableKeys),
      examples: variableKeys.map((key) => T.SAMPLES[key]),
      headerHandle,
    });

    doc.metaTemplateId = result.id;

    doc.status = String(result.status || "PENDING").toUpperCase();
  }

  try {
    const saved = await MessageTemplate.create(doc);

    return res.status(201).json({ success: true, data: saved });
  } catch (error) {
    if (error.code === 11000) {
      throw fail(409, "A template with this name already exists");
    }

    throw error;
  }
});

/* ================================================================
   SYNC WHATSAPP TEMPLATE STATUS
================================================================ */

exports.syncTemplate = wrap(async (req, res) => {
  const tenantId = getTenantId(req);

  if (!isObjectId(req.params.id)) {
    throw fail(400, "Invalid template ID");
  }

  const template = await MessageTemplate.findOne({
    _id: req.params.id,
    tenantId,
    isDeleted: false,
  });

  if (!template) {
    throw fail(404, "Template not found");
  }

  if (template.channel !== "whatsapp") {
    return res.json({ success: true, data: template });
  }

  const remote = await wa.getTemplateStatus(template.name);

  if (remote) {
    template.status = String(remote.status || "PENDING").toUpperCase();

    template.rejectedReason =
      remote.rejected_reason && remote.rejected_reason !== "NONE"
        ? remote.rejected_reason
        : undefined;

    await template.save();
  }

  return res.json({ success: true, data: template });
});

/* ================================================================
   DELETE TEMPLATE
================================================================ */

exports.deleteTemplate = wrap(async (req, res) => {
  const tenantId = getTenantId(req);

  if (!isObjectId(req.params.id)) {
    throw fail(400, "Invalid template ID");
  }

  const template = await MessageTemplate.findOne({
    _id: req.params.id,
    tenantId,
    isDeleted: false,
  });

  if (!template) {
    throw fail(404, "Template not found");
  }

  if (template.channel === "whatsapp" && template.status !== "DRAFT") {
    await wa.deleteTemplate(template.name).catch((error) => {
      console.warn("Meta template delete failed:", error.message);
    });
  }

  template.isDeleted = true;
  template.name = `${template.name}__deleted_${Date.now()}`;

  await template.save();

  return res.json({ success: true, message: "Template deleted" });
});

/* ================================================================
   PREVIEW TEMPLATE
================================================================ */

exports.previewTemplate = wrap(async (req, res) => {
  const tenantId = getTenantId(req);

  const { invoiceId, invoiceNumber, body, subject } = req.body || {};

  let invoice = null;

  if (invoiceId || invoiceNumber) {
    invoice = await findInvoiceForShare({
      SalesInvoice: getSalesInvoiceModel(req),
      PurchaseBill: getPurchaseBillModel(req),
      tenantId,
      invoiceId,
      invoiceNumber,
    });
  }

  const values = invoice ? T.buildValues(invoice) : T.SAMPLES;

  return res.json({
    success: true,
    data: {
      body: T.renderNamed(body || "", values),
      subject: T.renderNamed(subject || "", values),
    },
  });
});