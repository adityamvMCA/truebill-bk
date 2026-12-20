const mongoose = require("mongoose");
const CentralUser = require("../../../models/User");
const { getReadyTenantConnection } = require("../../../tenancy/tenantConnectionManager");
const { getTenantAccountingModels } = require("../../../tenancy/tenantAccountingModels");
const { getNextSequence } = require("../../../utils/sequenceGenerator");

const createError = (message, statusCode = 400) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
};

const rupeesToPaiseSafe = (val, label = "Amount") => {
  const num = Number(val ?? 0);
  if (!Number.isFinite(num) || num < 0) {
    throw createError(`${label} must be a non-negative number`);
  }
  const paise = Math.round(num * 100);
  if (!Number.isSafeInteger(paise)) {
    throw createError(`${label} exceeds safe range`);
  }
  return paise;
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

const computeWindowSummary = async ({ models, tenantId, fromDate, toDate, userId = null, openingCashPaise = 0 }) => {
  const match = {
    tenantId: new mongoose.Types.ObjectId(String(tenantId)),
    isDeleted: false,
    status: "POSTED",
    isQuickBill: true,
    createdAt: {
      $gte: fromDate,
      $lte: toDate,
    },
  };

  if (userId && mongoose.isObjectIdOrHexString(userId)) {
    match.createdBy = new mongoose.Types.ObjectId(String(userId));
  }

  const invoices = await models.SalesInvoice.find(match)
    .select("_id totalAmountPaise paidAmountPaise outstandingAmountPaise cgstAmountPaise sgstAmountPaise igstAmountPaise paymentMode")
    .lean();

  const invoiceIds = invoices.map((i) => i._id);
  const receiptTotals = {
    CASH: 0,
    UPI: 0,
    CARD: 0,
    BANK_TRANSFER: 0,
  };

  if (invoiceIds.length > 0 && models.CustomerReceipt) {
    const receipts = await models.CustomerReceipt.find({
      tenantId,
      isDeleted: { $ne: true },
      "allocations.salesInvoiceId": { $in: invoiceIds },
    })
      .select("receiptMethod allocations")
      .lean();

    const idSet = new Set(invoiceIds.map(String));
    for (const r of receipts) {
      const method = String(r.receiptMethod || "").toUpperCase();
      if (!(method in receiptTotals)) continue;
      for (const alloc of r.allocations || []) {
        if (idSet.has(String(alloc.salesInvoiceId))) {
          receiptTotals[method] += Number(alloc.amountPaise) || 0;
        }
      }
    }
  }

  let grossSalesPaise = 0;
  let taxTotalPaise = 0;
  let creditOutstandingPaise = 0;

  for (const inv of invoices) {
    grossSalesPaise += Number(inv.totalAmountPaise) || 0;
    taxTotalPaise +=
      (Number(inv.cgstAmountPaise) || 0) +
      (Number(inv.sgstAmountPaise) || 0) +
      (Number(inv.igstAmountPaise) || 0);
    creditOutstandingPaise += Number(inv.outstandingAmountPaise) || 0;
  }

  const expectedCashPaise = openingCashPaise + receiptTotals.CASH;

  return {
    totalBills: invoices.length,
    grossSalesPaise,
    taxTotalPaise,
    cashPaise: receiptTotals.CASH,
    upiPaise: receiptTotals.UPI,
    cardPaise: receiptTotals.CARD,
    bankTransferPaise: receiptTotals.BANK_TRANSFER,
    creditOutstandingPaise,
    expectedCashPaise,
  };
};

const getCurrentShift = async ({ tenant, userId }) => {
  const { tenantId, models } = resolveCtx(tenant);

  const shift = await models.CounterShift.findOne({
    tenantId,
    cashierUserId: userId,
    status: "OPEN",
  })
    .sort({ openedAt: -1 })
    .lean();

  const todayStart = new Date();
  todayStart.setUTCHours(0, 0, 0, 0);
  const now = new Date();

  const todaySummary = await computeWindowSummary({
    models,
    tenantId,
    fromDate: todayStart,
    toDate: now,
  });

  if (!shift) {
    return { activeShift: null, liveSummary: null, todaySummary };
  }

  const liveSummary = await computeWindowSummary({
    models,
    tenantId,
    fromDate: shift.openedAt,
    toDate: now,
    userId,
    openingCashPaise: shift.openingCashPaise,
  });

  return { activeShift: shift, liveSummary, todaySummary };
};

const openShift = async ({ tenant, userId, payload = {} }) => {
  const { tenantId, connection, models } = resolveCtx(tenant);

  const existing = await models.CounterShift.findOne({
    tenantId,
    cashierUserId: userId,
    status: "OPEN",
  }).lean();

  if (existing) {
    throw createError(`Shift ${existing.shiftNumber} is already open`, 409);
  }

  const openingCashPaise = rupeesToPaiseSafe(payload.openingCash ?? 0, "Opening cash");
  let cashierName = null;
  if (models?.User) {
    const tu = await models.User.findById(userId).select("name username email").lean();
    cashierName = tu?.name || tu?.username || tu?.email || null;
  }
  if (!cashierName && CentralUser && CentralUser.db?.readyState === 1) {
    const u = await CentralUser.findById(userId).select("name username email").lean();
    cashierName = u?.name || u?.username || u?.email || null;
  }

  let warehouseId = null;
  if (payload.warehouseId) {
    if (!mongoose.isObjectIdOrHexString(payload.warehouseId)) {
      throw createError("Invalid warehouseId");
    }
    const wh = await models.Warehouse.findOne({
      _id: payload.warehouseId,
      tenantId,
      status: "ACTIVE",
    }).lean();
    if (!wh) throw createError("Selected warehouse not found or inactive", 404);
    warehouseId = wh._id;
  }

  const shiftNumber = await getNextSequence("SHF", String(tenantId), 4, { connection });

  const shift = await models.CounterShift.create({
    tenantId,
    shiftNumber,
    cashierUserId: userId,
    cashierName,
    warehouseId,
    status: "OPEN",
    openedAt: new Date(),
    openingCashPaise,
    expectedCashPaise: openingCashPaise,
    notes: String(payload.notes || "").trim() || null,
  });

  return shift.toObject();
};

const closeShift = async ({ tenant, userId, shiftId, payload = {} }) => {
  const { tenantId, models } = resolveCtx(tenant);

  const filter = { tenantId, cashierUserId: userId, status: "OPEN" };
  if (shiftId) {
    if (!mongoose.isObjectIdOrHexString(shiftId)) throw createError("Invalid shiftId");
    filter._id = shiftId;
  }

  const shift = await models.CounterShift.findOne(filter);
  if (!shift) {
    throw createError("No open counter shift found to close", 404);
  }

  const closedAt = new Date();
  const closingDeclaredCashPaise = rupeesToPaiseSafe(
    payload.closingDeclaredCash ?? 0,
    "Closing counted cash",
  );

  const summary = await computeWindowSummary({
    models,
    tenantId,
    fromDate: shift.openedAt,
    toDate: closedAt,
    userId,
    openingCashPaise: shift.openingCashPaise,
  });

  shift.status = "CLOSED";
  shift.closedAt = closedAt;
  shift.closingDeclaredCashPaise = closingDeclaredCashPaise;
  shift.expectedCashPaise = summary.expectedCashPaise;
  shift.variancePaise = closingDeclaredCashPaise - summary.expectedCashPaise;
  shift.summary = {
    totalBills: summary.totalBills,
    grossSalesPaise: summary.grossSalesPaise,
    taxTotalPaise: summary.taxTotalPaise,
    cashPaise: summary.cashPaise,
    upiPaise: summary.upiPaise,
    cardPaise: summary.cardPaise,
    bankTransferPaise: summary.bankTransferPaise,
    creditOutstandingPaise: summary.creditOutstandingPaise,
  };
  if (payload.notes !== undefined) {
    shift.notes = String(payload.notes || "").trim() || shift.notes;
  }

  await shift.save();
  return shift.toObject();
};

const listShifts = async ({ tenant, page = 1, limit = 20 }) => {
  const { tenantId, models } = resolveCtx(tenant);
  const p = Math.max(Number(page) || 1, 1);
  const l = Math.min(Math.max(Number(limit) || 20, 1), 100);

  const [data, total] = await Promise.all([
    models.CounterShift.find({ tenantId })
      .sort({ openedAt: -1 })
      .skip((p - 1) * l)
      .limit(l)
      .lean(),
    models.CounterShift.countDocuments({ tenantId }),
  ]);

  return {
    data,
    pagination: { page: p, limit: l, total, totalPages: Math.max(1, Math.ceil(total / l)) },
  };
};

module.exports = {
  getCurrentShift,
  openShift,
  closeShift,
  listShifts,
};
