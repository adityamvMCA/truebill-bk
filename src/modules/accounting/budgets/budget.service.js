const mongoose = require("mongoose");
const {
  getReadyTenantConnection,
} = require("../../../tenancy/tenantConnectionManager");
const {
  getTenantAccountingModels,
} = require("../../../tenancy/tenantAccountingModels");
const { rupeesToPaise } = require("../journals/journal.service");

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

const computeActualPaise = async (models, tenantId, budget, expenseLedgerIds) => {
  const start = new Date(budget.startDate);
  const end = new Date(budget.endDate);
  end.setHours(23, 59, 59, 999);

  const targetIds = budget.ledgerId
    ? [new mongoose.Types.ObjectId(budget.ledgerId)]
    : expenseLedgerIds.map((id) => new mongoose.Types.ObjectId(id));

  let postedPaise = 0;
  if (targetIds.length > 0) {
    const agg = await models.Journal.aggregate([
      {
        $match: {
          tenantId: new mongoose.Types.ObjectId(tenantId),
          postingDate: { $gte: start, $lte: end },
          "lines.ledgerId": { $in: targetIds },
        },
      },
      { $unwind: "$lines" },
      { $match: { "lines.ledgerId": { $in: targetIds } } },
      {
        $group: {
          _id: null,
          net: { $sum: { $subtract: ["$lines.debitPaise", "$lines.creditPaise"] } },
        },
      },
    ]);
    postedPaise = Math.max(0, Number(agg[0]?.net || 0));
  }

  // Pending (NEW) expenses not yet posted to Journal
  const expMatch = {
    tenantId: new mongoose.Types.ObjectId(tenantId),
    status: "NEW",
    expenseDate: { $gte: start, $lte: end },
  };
  const expAgg = await models.Expense.aggregate([
    { $match: expMatch },
    { $unwind: "$lines" },
    ...(budget.ledgerId
      ? [{ $match: { "lines.expenseLedgerId": new mongoose.Types.ObjectId(budget.ledgerId) } }]
      : []),
    { $group: { _id: null, total: { $sum: "$lines.amountPaise" } } },
  ]);
  const pendingPaise = Math.max(0, Number(expAgg[0]?.total || 0));

  return { postedPaise, pendingPaise, totalSpentPaise: postedPaise + pendingPaise };
};

const listBudgets = async ({ tenant, query = {} }) => {
  const { models, tenantId } = getModels(tenant);
  const filter = { tenantId };
  if (query.status && ["ACTIVE", "ARCHIVED"].includes(String(query.status).toUpperCase())) {
    filter.status = String(query.status).toUpperCase();
  }

  const [budgets, expenseLedgers] = await Promise.all([
    models.Budget.find(filter).sort({ startDate: -1, createdAt: -1 }).lean(),
    models.Ledger.find({ tenantId, nature: "EXPENSE", isActive: true })
      .select("_id code name")
      .sort({ name: 1 })
      .lean(),
  ]);

  const expenseLedgerIds = expenseLedgers.map((l) => l._id);

  const enriched = await Promise.all(
    budgets.map(async (b) => {
      const { postedPaise, pendingPaise, totalSpentPaise } = await computeActualPaise(
        models,
        tenantId,
        b,
        expenseLedgerIds,
      );
      const allocated = Number(b.allocatedAmountPaise || 0);
      const remainingPaise = allocated - totalSpentPaise;
      const utilizationPercent =
        allocated > 0 ? Math.round((totalSpentPaise / allocated) * 1000) / 10 : 0;

      let alertState = "OK";
      if (utilizationPercent >= 100) alertState = "EXCEEDED";
      else if (utilizationPercent >= Number(b.alertThresholdPercent || 80)) alertState = "WARNING";

      return {
        ...b,
        postedPaise,
        pendingPaise,
        spentPaise: totalSpentPaise,
        remainingPaise,
        utilizationPercent,
        alertState,
      };
    }),
  );

  return {
    budgets: enriched,
    expenseLedgers,
  };
};

const createBudget = async ({ tenant, userId, payload }) => {
  const { models, tenantId } = getModels(tenant);
  const name = String(payload?.name || "").trim();
  if (!name) throw createError("Budget name is required");

  const startDate = new Date(payload.startDate);
  const endDate = new Date(payload.endDate);
  if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime()) || endDate < startDate) {
    throw createError("Valid start and end dates are required");
  }

  const allocatedAmountPaise = rupeesToPaise(payload.allocatedAmount ?? payload.allocatedAmountRupees, "Budget amount");
  if (allocatedAmountPaise < 100) throw createError("Budget amount must be at least ₹1");

  let ledgerId = null;
  let ledgerCode = "";
  let ledgerName = "All Expense Ledgers";

  if (payload.ledgerId) {
    if (!mongoose.isObjectIdOrHexString(payload.ledgerId)) {
      throw createError("Invalid expense ledger");
    }
    const ledger = await models.Ledger.findOne({ _id: payload.ledgerId, tenantId }).lean();
    if (!ledger) throw createError("Selected expense ledger not found", 404);
    ledgerId = ledger._id;
    ledgerCode = ledger.code;
    ledgerName = ledger.name;
  }

  return models.Budget.create({
    tenantId,
    name,
    fiscalYear: String(payload.fiscalYear || "2026-27").trim(),
    periodType: ["MONTHLY", "QUARTERLY", "YEARLY"].includes(payload.periodType)
      ? payload.periodType
      : "MONTHLY",
    startDate,
    endDate,
    ledgerId,
    ledgerCode,
    ledgerName,
    allocatedAmountPaise,
    alertThresholdPercent: Math.min(100, Math.max(10, Number(payload.alertThresholdPercent) || 80)),
    blockOnExceed: Boolean(payload.blockOnExceed),
    status: "ACTIVE",
    notes: String(payload.notes || "").trim(),
    createdBy: userId,
    updatedBy: userId,
  });
};

const updateBudget = async ({ tenant, userId, id, payload }) => {
  const { models, tenantId } = getModels(tenant);
  if (!mongoose.isObjectIdOrHexString(id)) throw createError("Invalid budget ID");
  const doc = await models.Budget.findOne({ _id: id, tenantId });
  if (!doc) throw createError("Budget not found", 404);

  if (payload.name !== undefined) doc.name = String(payload.name || "").trim() || doc.name;
  if (payload.allocatedAmount !== undefined) {
    doc.allocatedAmountPaise = rupeesToPaise(payload.allocatedAmount, "Budget amount");
  }
  if (payload.alertThresholdPercent !== undefined) {
    doc.alertThresholdPercent = Math.min(100, Math.max(10, Number(payload.alertThresholdPercent) || 80));
  }
  if (payload.blockOnExceed !== undefined) doc.blockOnExceed = Boolean(payload.blockOnExceed);
  if (payload.status && ["ACTIVE", "ARCHIVED"].includes(payload.status)) doc.status = payload.status;
  if (payload.notes !== undefined) doc.notes = String(payload.notes || "").trim();
  doc.updatedBy = userId;
  await doc.save();
  return doc;
};

const deleteBudget = async ({ tenant, id }) => {
  const { models, tenantId } = getModels(tenant);
  if (!mongoose.isObjectIdOrHexString(id)) throw createError("Invalid budget ID");
  const res = await models.Budget.deleteOne({ _id: id, tenantId });
  if (!res.deletedCount) throw createError("Budget not found", 404);
  return { deleted: true };
};

module.exports = { listBudgets, createBudget, updateBudget, deleteBudget };
