const mongoose = require("mongoose");
const {
  getReadyTenantConnection,
} = require("../../tenancy/tenantConnectionManager");
const {
  getTenantAccountingModels,
} = require("../../tenancy/tenantAccountingModels");

const createError = (message, statusCode = 400) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
};

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const getModels = (tenant) => {
  const connection = getReadyTenantConnection(tenant);
  const models = getTenantAccountingModels(connection);
  return { connection, models, tenantId: tenant._id };
};

const listPriceLists = async ({ tenant, query = {} }) => {
  const { models, tenantId } = getModels(tenant);
  const filter = { tenantId };
  if (query.status && ["ACTIVE", "INACTIVE"].includes(String(query.status).toUpperCase())) {
    filter.status = String(query.status).toUpperCase();
  }
  if (query.search) {
    const rx = new RegExp(String(query.search).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    filter.$or = [{ name: rx }, { description: rx }];
  }
  return models.PriceList.find(filter).sort({ isDefault: -1, name: 1 }).lean();
};

const sanitizeItems = async (items = [], Product, tenantId) => {
  if (!Array.isArray(items) || items.length === 0) return [];
  const validIds = items
    .map((i) => String(i.productId || ""))
    .filter((id) => mongoose.isObjectIdOrHexString(id));
  const prods = await Product.find({
    tenantId,
    _id: { $in: validIds },
    isDeleted: { $ne: true },
  })
    .select("_id productCode name")
    .lean();
  const prodMap = new Map(prods.map((p) => [String(p._id), p]));

  const seen = new Set();
  const result = [];
  for (const row of items) {
    const pid = String(row.productId || "");
    if (!pid || seen.has(pid) || !prodMap.has(pid)) continue;
    seen.add(pid);
    const prod = prodMap.get(pid);
    const customRate =
      row.customRate === null || row.customRate === undefined || row.customRate === ""
        ? null
        : Math.max(0, round2(row.customRate));
    const discountPercent = Math.min(100, Math.max(0, round2(row.discountPercent || 0)));
    result.push({
      productId: prod._id,
      productCode: prod.productCode || "",
      productName: prod.name || "",
      customRate,
      discountPercent,
    });
  }
  return result;
};

const createPriceList = async ({ tenant, userId, payload }) => {
  const { models, tenantId } = getModels(tenant);
  const name = String(payload?.name || "").trim();
  if (!name) throw createError("Price list name is required");

  const dup = await models.PriceList.findOne({
    tenantId,
    name: { $regex: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") },
  }).lean();
  if (dup) throw createError(`Price list "${name}" already exists`, 409);

  if (payload.isDefault) {
    await models.PriceList.updateMany({ tenantId }, { $set: { isDefault: false } });
  }

  const items = await sanitizeItems(payload.items, models.Product, tenantId);

  return models.PriceList.create({
    tenantId,
    name,
    description: String(payload.description || "").trim(),
    defaultDiscountPercent: Math.min(100, Math.max(0, round2(payload.defaultDiscountPercent || 0))),
    markupPercent: Math.min(500, Math.max(-90, round2(payload.markupPercent || 0))),
    isDefault: Boolean(payload.isDefault),
    status: payload.status === "INACTIVE" ? "INACTIVE" : "ACTIVE",
    items,
    createdBy: userId,
    updatedBy: userId,
  });
};

const updatePriceList = async ({ tenant, userId, id, payload }) => {
  const { models, tenantId } = getModels(tenant);
  if (!mongoose.isObjectIdOrHexString(id)) throw createError("Invalid price list ID");
  const doc = await models.PriceList.findOne({ _id: id, tenantId });
  if (!doc) throw createError("Price list not found", 404);

  if (payload.name !== undefined) {
    const name = String(payload.name || "").trim();
    if (!name) throw createError("Price list name is required");
    const dup = await models.PriceList.findOne({
      tenantId,
      _id: { $ne: doc._id },
      name: { $regex: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") },
    }).lean();
    if (dup) throw createError(`Price list "${name}" already exists`, 409);
    doc.name = name;
  }

  if (payload.description !== undefined) doc.description = String(payload.description || "").trim();
  if (payload.defaultDiscountPercent !== undefined) {
    doc.defaultDiscountPercent = Math.min(100, Math.max(0, round2(payload.defaultDiscountPercent)));
  }
  if (payload.markupPercent !== undefined) {
    doc.markupPercent = Math.min(500, Math.max(-90, round2(payload.markupPercent)));
  }
  if (payload.status !== undefined) {
    doc.status = payload.status === "INACTIVE" ? "INACTIVE" : "ACTIVE";
  }
  if (payload.isDefault !== undefined) {
    if (payload.isDefault) {
      await models.PriceList.updateMany(
        { tenantId, _id: { $ne: doc._id } },
        { $set: { isDefault: false } },
      );
    }
    doc.isDefault = Boolean(payload.isDefault);
  }
  if (Array.isArray(payload.items)) {
    doc.items = await sanitizeItems(payload.items, models.Product, tenantId);
  }
  doc.updatedBy = userId;
  await doc.save();
  return doc;
};

const deletePriceList = async ({ tenant, id }) => {
  const { models, tenantId } = getModels(tenant);
  if (!mongoose.isObjectIdOrHexString(id)) throw createError("Invalid price list ID");
  const res = await models.PriceList.deleteOne({ _id: id, tenantId });
  if (!res.deletedCount) throw createError("Price list not found", 404);
  return { deleted: true };
};

const resolveRatesBulk = async ({ tenant, customerId, priceListName }) => {
  const { models, tenantId } = getModels(tenant);
  let targetName = String(priceListName || "").trim();

  if (!targetName && customerId && mongoose.isObjectIdOrHexString(customerId)) {
    const customer = await models.Customer.findOne({ _id: customerId, tenantId })
      .select("priceList customerName")
      .lean();
    targetName = String(customer?.priceList || "Standard").trim();
  }

  let list = null;
  if (targetName) {
    list = await models.PriceList.findOne({
      tenantId,
      status: "ACTIVE",
      name: { $regex: new RegExp(`^${targetName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") },
    }).lean();
  }
  if (!list && !targetName) {
    list = await models.PriceList.findOne({
      tenantId,
      status: "ACTIVE",
      isDefault: true,
    }).lean();
  }

  if (!list) {
    return {
      priceList: targetName || "Standard",
      found: false,
      defaultDiscountPercent: 0,
      markupPercent: 0,
      itemsByProductId: {},
    };
  }

  const itemsByProductId = {};
  for (const row of list.items || []) {
    itemsByProductId[String(row.productId)] = {
      customRate: row.customRate,
      discountPercent: Number(row.discountPercent || 0),
    };
  }

  return {
    priceList: list.name,
    found: true,
    defaultDiscountPercent: Number(list.defaultDiscountPercent || 0),
    markupPercent: Number(list.markupPercent || 0),
    itemsByProductId,
  };
};

module.exports = {
  listPriceLists,
  createPriceList,
  updatePriceList,
  deletePriceList,
  resolveRatesBulk,
};
