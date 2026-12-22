const mongoose = require("mongoose");
const { createDocToken } = require("./documentToken");

const httpError = (message, statusCode) =>
  Object.assign(new Error(message), { statusCode, retryable: false });

const inr = (paise) =>
  new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" }).format(
    (Number(paise) || 0) / 100,
  );

const dateText = (d) => {
  if (!d) return "N/A";
  const parsed = new Date(d);
  if (Number.isNaN(parsed.getTime())) return "N/A";
  return parsed.toLocaleDateString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
};

const formatAddress = (party = {}) =>
  [party.address, party.city, party.state, party.pincode].filter(Boolean).join(", ");

const enrichCustomer = async (models, tenantId, doc) => {
  if (!doc?.customerId || !models?.Customer) return doc;
  const customer = await models.Customer.findOne({ _id: doc.customerId, tenantId }).lean();
  if (!customer) return doc;

  const addr = formatAddress(customer);
  doc.customerName = doc.customerName || customer.customerName || customer.name;
  doc.customerCode = doc.customerCode || customer.customerCode;
  doc.customerPhone =
    doc.customerPhone ||
    doc.contactPhone ||
    customer.whatsappNumber ||
    customer.mobile ||
    customer.phone ||
    customer.alternatePhone ||
    null;
  doc.customerEmail = doc.customerEmail || customer.email || null;
  doc.customerGstNo = doc.customerGstNo || customer.gstNo || null;
  doc.billingAddress = doc.billingAddress || customer.billingAddress || addr || null;
  doc.shippingAddress = doc.shippingAddress || customer.shippingAddress || doc.billingAddress || null;
  return doc;
};

const enrichSupplier = async (models, tenantId, doc) => {
  if (!doc?.supplierId || !models?.Supplier) return doc;
  const supplier = await models.Supplier.findOne({ _id: doc.supplierId, tenantId }).lean();
  if (!supplier) return doc;

  const addr = formatAddress(supplier);
  doc.supplierName = doc.supplierName || supplier.supplierName || supplier.name;
  doc.supplierCode = doc.supplierCode || supplier.supplierCode;
  doc.supplierPhone =
    doc.supplierPhone ||
    supplier.whatsappNumber ||
    supplier.mobile ||
    supplier.phone ||
    supplier.alternatePhone ||
    null;
  doc.supplierEmail = doc.supplierEmail || supplier.email || null;
  doc.supplierGstNo = doc.supplierGstNo || supplier.gstNo || null;
  doc.supplierAddress = doc.supplierAddress || supplier.billingAddress || supplier.address || addr || null;
  doc.supplier = {
    ...(typeof doc.supplier === "object" && doc.supplier ? doc.supplier : {}),
    supplierName: doc.supplier?.supplierName || supplier.supplierName || supplier.name,
    supplierCode: doc.supplier?.supplierCode || supplier.supplierCode,
    gstNo: doc.supplier?.gstNo || supplier.gstNo,
    phone: doc.supplier?.phone || doc.supplierPhone,
    email: doc.supplier?.email || doc.supplierEmail,
    billingAddress: doc.supplier?.billingAddress || doc.supplierAddress,
  };
  return doc;
};

const enrichParty = async (models, tenantId, doc, partyKind) => {
  if (!doc) return doc;
  if (partyKind === "customer") return enrichCustomer(models, tenantId, doc);
  if (partyKind === "supplier") return enrichSupplier(models, tenantId, doc);
  if (partyKind === "party") {
    if (doc.partyType === "CUSTOMER" && doc.partyId && models?.Customer) {
      doc.customerId = doc.partyId;
      await enrichCustomer(models, tenantId, doc);
      doc.partyPhone = doc.customerPhone;
      doc.partyEmail = doc.customerEmail;
      doc.partyAddress = doc.billingAddress;
    } else if (doc.partyType === "SUPPLIER" && doc.partyId && models?.Supplier) {
      doc.supplierId = doc.partyId;
      await enrichSupplier(models, tenantId, doc);
      doc.partyPhone = doc.supplierPhone;
      doc.partyEmail = doc.supplierEmail;
      doc.partyAddress = doc.supplierAddress;
    }
    return doc;
  }
  if (partyKind === "supplierOptional" && doc.supplierId) {
    return enrichSupplier(models, tenantId, doc);
  }
  return doc;
};

const buildViewUrl = ({ tenantId, docType, ref }) => {
  try {
    const token = createDocToken({
      tenantId,
      docType,
      ref,
      ttlMinutes: 90 * 24 * 60,
    });
    const frontendBase = (process.env.FRONTEND_URL || "https://truebill.trustiqtech.com").replace(/\/$/, "");
    return `${frontendBase}/print/${encodeURIComponent(docType)}/${encodeURIComponent(token)}`;
  } catch {
    return "";
  }
};

/**
 * Factory for standard document handlers registered in registry.js.
 */
const { getDefaultTemplateName } = require("./whatsappModuleCatalog");

const buildDocHandler = ({
  docType,
  printKind = docType,
  messageKind = "message",
  permission,
  whatsappTemplate,
  defaultVariableKeys = ["customerName", "invoiceNumber", "amountNumber", "companyName", "contact"],
  modelKey,
  numberField,
  extraNumberFields = [],
  partyKind = "none", // customer | supplier | party | supplierOptional | none
  dateField = "createdAt",
  filenamePrefix,
  notFoundMessage,
  cancelledMessage = "Cancelled document cannot be shared",
  customLoad,
  sort = null,
}) => ({
  docType,
  printKind,
  messageKind,
  permission,
  whatsappTemplate: whatsappTemplate || getDefaultTemplateName(docType),
  defaultVariableKeys,

  async load({ models, tenantId, ref }) {
    const Model = models?.[modelKey];
    if (!Model) throw httpError(`${modelKey} model is unavailable`, 500);

    let doc;
    if (customLoad) {
      doc = await customLoad({ Model, models, tenantId, ref });
    } else {
      const cleanRef = String(ref || "").trim();
      const upperRef = cleanRef.toUpperCase();
      const orClauses = [{ [numberField]: upperRef }, { [numberField]: cleanRef }];
      for (const f of extraNumberFields) {
        orClauses.push({ [f]: upperRef }, { [f]: cleanRef });
      }
      if (mongoose.Types.ObjectId.isValid(cleanRef)) {
        orClauses.push({ _id: new mongoose.Types.ObjectId(cleanRef) });
      }

      let q = Model.findOne({
        tenantId,
        $or: orClauses,
        isDeleted: { $ne: true },
      });
      if (sort) q = q.sort(sort);
      doc = await q.lean();
    }

    if (!doc) throw httpError(notFoundMessage || `${docType} not found`, 404);
    await enrichParty(models, tenantId, doc, partyKind);
    return doc;
  },

  assertShareable(doc) {
    if (doc?.status === "CANCELLED") {
      throw httpError(cancelledMessage, 409);
    }
  },

  number: (doc) => String(doc?.[numberField] || doc?._id || ""),
  filename: (doc) => `${filenamePrefix || docType}-${doc?.[numberField] || doc?._id || "Doc"}.pdf`,

  logFields: (doc) => ({
    customerName: doc.customerName || doc.supplierName || doc.partyName || doc.payeeName || "Party",
    customerCode: doc.customerCode || doc.supplierCode || "",
    invoiceNumber: String(doc?.[numberField] || doc?._id || ""),
  }),

  async phone({ models, tenantId, doc }) {
    await enrichParty(models, tenantId, doc, partyKind);
    return doc.customerPhone || doc.supplierPhone || doc.partyPhone || doc.contactPhone || null;
  },

  variables(doc, tenant) {
    const docNum = String(doc?.[numberField] || "");
    const amountPaise =
      doc.totalAmountPaise ??
      doc.amountPaise ??
      (doc.totalAmount !== undefined ? Math.round(Number(doc.totalAmount) * 100) : 0);
    const amountNumber = (Number(amountPaise || 0) / 100).toLocaleString("en-IN", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    const companyName =
      tenant?.businessName || tenant?.companyName || tenant?.name || "Company";
    const contact =
      tenant?.phone || tenant?.mobile || tenant?.whatsapp || tenant?.email || companyName;

    return {
      customerName:
        doc.customerName || doc.supplierName || doc.partyName || doc.payeeName || "Customer",
      invoiceNumber: docNum,
      orderNumber: docNum,
      amountNumber,
      totalAmount: inr(amountPaise),
      documentDate: dateText(doc[dateField] || doc.createdAt),
      companyName,
      contact,
      viewUrl: buildViewUrl({
        tenantId: doc.tenantId || tenant?._id || tenant?.id,
        docType,
        ref: docNum,
      }),
    };
  },
});

module.exports = {
  httpError,
  inr,
  dateText,
  formatAddress,
  enrichCustomer,
  enrichSupplier,
  enrichParty,
  buildViewUrl,
  buildDocHandler,
};
