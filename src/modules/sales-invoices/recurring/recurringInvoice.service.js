const mongoose = require("mongoose");
const { getReadyTenantConnection } = require("../../../tenancy/tenantConnectionManager");
const { getTenantAccountingModels } = require("../../../tenancy/tenantAccountingModels");
const salesInvoiceService = require("../salesInvoice.service");
const { queueDocumentShare } = require("../../../services/documents/documentShare.service");

const createError = (message, statusCode = 400) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
};

const toDateOnlyString = (date = new Date()) => {
  const d = new Date(date);
  return d.toISOString().slice(0, 10);
};

const advanceDate = (currentDate, frequency) => {
  const next = new Date(currentDate);
  if (frequency === "WEEKLY") next.setUTCDate(next.getUTCDate() + 7);
  else if (frequency === "QUARTERLY") next.setUTCMonth(next.getUTCMonth() + 3);
  else if (frequency === "YEARLY") next.setUTCFullYear(next.getUTCFullYear() + 1);
  else next.setUTCMonth(next.getUTCMonth() + 1);
  return next;
};

const resolveCtx = (tenant) => {
  const tenantId = tenant?._id ?? tenant?.id;
  if (!mongoose.isObjectIdOrHexString(tenantId)) {
    throw createError("Resolved tenant context is required", 500);
  }
  const connection = getReadyTenantConnection(tenant);
  const models = getTenantAccountingModels(connection);
  return { tenantId, connection, models };
};

const listProfiles = async ({ tenant, status }) => {
  const { tenantId, models } = resolveCtx(tenant);
  const filter = { tenantId, isDeleted: false };
  if (status && ["ACTIVE", "PAUSED", "COMPLETED"].includes(status)) {
    filter.status = status;
  }
  const data = await models.RecurringInvoice.find(filter)
    .sort({ nextRunDate: 1, createdAt: -1 })
    .lean();
  return { data };
};

const createProfile = async ({ tenant, userId, payload = {} }) => {
  const { tenantId, models } = resolveCtx(tenant);
  const profileName = String(payload.profileName || "").trim();
  if (!profileName) throw createError("Profile name is required");

  if (!mongoose.isObjectIdOrHexString(payload.customerId)) {
    throw createError("Valid customerId is required");
  }
  const customer = await models.Customer.findOne({
    _id: payload.customerId,
    tenantId,
    isDeleted: false,
    status: "Active",
  }).lean();
  if (!customer) throw createError("Active customer not found", 404);

  const frequency = String(payload.frequency || "MONTHLY").toUpperCase();
  if (!["WEEKLY", "MONTHLY", "QUARTERLY", "YEARLY"].includes(frequency)) {
    throw createError("Invalid recurring frequency");
  }

  const startDate = new Date(`${String(payload.startDate || toDateOnlyString()).slice(0, 10)}T00:00:00.000Z`);
  if (Number.isNaN(startDate.getTime())) throw createError("Invalid start date");

  const endDate = payload.endDate
    ? new Date(`${String(payload.endDate).slice(0, 10)}T00:00:00.000Z`)
    : null;
  if (endDate && (Number.isNaN(endDate.getTime()) || endDate < startDate)) {
    throw createError("End date must be on or after start date");
  }

  if (!Array.isArray(payload.items) || payload.items.length === 0) {
    throw createError("At least one product item is required");
  }

  const productIds = payload.items.map((it) => it.productId);
  const products = await models.Product.find({
    _id: { $in: productIds },
    tenantId,
    isDeleted: false,
    status: "ACTIVE",
  })
    .select("_id name gstRate salePrice")
    .lean();
  const productMap = new Map(products.map((p) => [String(p._id), p]));

  const cleanItems = payload.items.map((it) => {
    const prod = productMap.get(String(it.productId));
    if (!prod) throw createError("Selected product is missing or inactive", 404);
    return {
      productId: prod._id,
      productName: prod.name,
      quantity: Number(it.quantity) || 1,
      unitRate: Number(it.unitRate ?? prod.salePrice ?? 0),
      discountPercent: Number(it.discountPercent || 0),
      gstRate: Number(it.gstRate ?? prod.gstRate ?? 0),
    };
  });

  const created = await models.RecurringInvoice.create({
    tenantId,
    profileName,
    customerId: customer._id,
    customerName: customer.customerName,
    customerCode: customer.customerCode || "",
    frequency,
    startDate,
    nextRunDate: startDate,
    endDate,
    paymentTerms: String(payload.paymentTerms || customer.paymentTerms || "Due on Receipt").trim(),
    taxMode: payload.taxMode || "INTRA_STATE",
    updateStock: Boolean(payload.updateStock),
    autoPost: Boolean(payload.autoPost),
    status: "ACTIVE",
    items: cleanItems,
    notes: String(payload.notes || "").trim() || null,
    createdBy: userId,
  });

  return created.toObject();
};

const updateStatus = async ({ tenant, profileId, status }) => {
  const { tenantId, models } = resolveCtx(tenant);
  if (!mongoose.isObjectIdOrHexString(profileId)) throw createError("Invalid profile id");
  if (!["ACTIVE", "PAUSED"].includes(status)) throw createError("Status must be ACTIVE or PAUSED");

  const doc = await models.RecurringInvoice.findOneAndUpdate(
    { _id: profileId, tenantId, isDeleted: false },
    { $set: { status } },
    { new: true },
  ).lean();
  if (!doc) throw createError("Recurring profile not found", 404);
  return doc;
};

const deleteProfile = async ({ tenant, profileId }) => {
  const { tenantId, models } = resolveCtx(tenant);
  if (!mongoose.isObjectIdOrHexString(profileId)) throw createError("Invalid profile id");

  const doc = await models.RecurringInvoice.findOneAndUpdate(
    { _id: profileId, tenantId, isDeleted: false },
    { $set: { isDeleted: true } },
    { new: true },
  ).lean();
  if (!doc) throw createError("Recurring profile not found", 404);
  return { deleted: true };
};

const generateInvoiceFromProfile = async ({ tenant, userId, ipAddress, profileId }) => {
  const { tenantId, models } = resolveCtx(tenant);
  if (!mongoose.isObjectIdOrHexString(profileId)) throw createError("Invalid profile id");

  const profile = await models.RecurringInvoice.findOne({
    _id: profileId,
    tenantId,
    isDeleted: false,
  });
  if (!profile) throw createError("Recurring profile not found", 404);

  const invoiceDate = toDateOnlyString(new Date());
  const invoice = await salesInvoiceService.createSalesInvoice({
    tenant,
    userId,
    ipAddress,
    payload: {
      customerId: String(profile.customerId),
      invoiceDate,
      dueDate: invoiceDate,
      paymentTerms: profile.paymentTerms || "Due on Receipt",
      taxMode: profile.taxMode || "INTRA_STATE",
      updateStock: Boolean(profile.updateStock),
      action: profile.autoPost ? "SAVE_AND_POST" : "SAVE_CREATED",
      notes: profile.notes || `Recurring billing: ${profile.profileName}`,
      items: (profile.items || []).map((it) => ({
        productId: String(it.productId),
        quantity: Number(it.quantity),
        unitRate: Number(it.unitRate),
        discountPercent: Number(it.discountPercent || 0),
        gstRate: Number(it.gstRate || 0),
      })),
    },
  });

  const nextRun = advanceDate(profile.nextRunDate || new Date(), profile.frequency);
  profile.lastGeneratedAt = new Date();
  profile.lastInvoiceNumber = invoice.invoiceNumber;
  profile.generatedCount = (profile.generatedCount || 0) + 1;
  profile.nextRunDate = nextRun;
  if (profile.endDate && nextRun > profile.endDate) {
    profile.status = "COMPLETED";
  }
  await profile.save();

  if (invoice?.invoiceNumber) {
    queueDocumentShare({
      tenant,
      userId,
      docType: "invoice",
      ref: invoice.invoiceNumber,
      isAuto: true,
    });
  }

  return { profile: profile.toObject(), invoice };
};

const runDueProfiles = async ({ tenant, userId, ipAddress }) => {
  const { tenantId, models } = resolveCtx(tenant);
  const nowEnd = new Date();
  nowEnd.setUTCHours(23, 59, 59, 999);

  const due = await models.RecurringInvoice.find({
    tenantId,
    isDeleted: false,
    status: "ACTIVE",
    nextRunDate: { $lte: nowEnd },
  }).lean();

  const generated = [];
  const errors = [];
  for (const prof of due) {
    try {
      const res = await generateInvoiceFromProfile({
        tenant,
        userId,
        ipAddress,
        profileId: prof._id,
      });
      generated.push({ profileId: prof._id, invoiceNumber: res.invoice.invoiceNumber });
    } catch (err) {
      errors.push({ profileId: prof._id, profileName: prof.profileName, message: err.message });
    }
  }

  return { checked: due.length, generated, errors };
};

module.exports = {
  listProfiles,
  createProfile,
  updateStatus,
  deleteProfile,
  generateInvoiceFromProfile,
  runDueProfiles,
};
