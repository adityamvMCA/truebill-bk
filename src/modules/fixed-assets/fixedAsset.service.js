const mongoose = require("mongoose");
const {
  getReadyTenantConnection,
} = require("../../tenancy/tenantConnectionManager");
const {
  getTenantAccountingModels,
} = require("../../tenancy/tenantAccountingModels");
const {
  postJournal,
  rupeesToPaise,
} = require("../accounting/journals/journal.service");
const { getNextSequence } = require("../../utils/sequenceGenerator");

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

const computeMonthlyDepPaise = (asset, months = 1) => {
  const nbv = Number(asset.netBookValuePaise || 0);
  const salvage = Number(asset.salvageValuePaise || 0);
  const depreciableRemaining = Math.max(0, nbv - salvage);
  if (depreciableRemaining <= 0 || asset.status !== "ACTIVE") return 0;

  let monthly = 0;
  if (asset.depreciationMethod === "SLM") {
    const base = Math.max(0, Number(asset.purchaseCostPaise || 0) - salvage);
    const totalMonths = Math.max(1, Number(asset.usefulLifeYears || 5) * 12);
    monthly = Math.round(base / totalMonths);
  } else {
    const rate = Number(asset.depreciationRatePercent || 15) / 100;
    monthly = Math.round((nbv * rate) / 12);
  }
  const planned = Math.max(0, monthly * Math.max(1, Number(months) || 1));
  return Math.min(depreciableRemaining, planned);
};

const ensureDepLedgers = async (models, tenantId, userId, session) => {
  let depExpense = await models.Ledger.findOne({
    tenantId,
    isActive: true,
    $or: [{ code: "DEP-EXP" }, { name: { $regex: /^depreciation/i }, nature: "EXPENSE" }],
  }).session(session);

  if (!depExpense) {
    const expGroup = await models.LedgerGroup.findOne({
      tenantId,
      nature: "EXPENSE",
    })
      .session(session)
      .lean();
    if (!expGroup) throw createError("No EXPENSE ledger group found to create Depreciation Expense ledger", 409);
    const [created] = await models.Ledger.create(
      [
        {
          tenantId,
          ledgerGroupId: expGroup._id,
          code: "DEP-EXP",
          name: "Depreciation Expense",
          type: "ACCOUNT",
          nature: "EXPENSE",
          normalBalance: "DEBIT",
          openingBalance: 0,
          openingBalanceType: "DEBIT",
          currentBalance: 0,
          currentBalanceType: "DEBIT",
          isActive: true,
          createdBy: userId,
          updatedBy: userId,
        },
      ],
      { session },
    );
    depExpense = created;
  }

  let accumDep = await models.Ledger.findOne({
    tenantId,
    isActive: true,
    $or: [{ code: "ACCUM-DEP" }, { name: { $regex: /accumulated depreciation/i } }],
  }).session(session);

  if (!accumDep) {
    const assetGroup = await models.LedgerGroup.findOne({
      tenantId,
      nature: "ASSET",
    })
      .session(session)
      .lean();
    if (!assetGroup) throw createError("No ASSET ledger group found to create Accumulated Depreciation ledger", 409);
    const [created] = await models.Ledger.create(
      [
        {
          tenantId,
          ledgerGroupId: assetGroup._id,
          code: "ACCUM-DEP",
          name: "Accumulated Depreciation",
          type: "ACCOUNT",
          nature: "ASSET",
          normalBalance: "CREDIT",
          openingBalance: 0,
          openingBalanceType: "CREDIT",
          currentBalance: 0,
          currentBalanceType: "CREDIT",
          isActive: true,
          createdBy: userId,
          updatedBy: userId,
        },
      ],
      { session },
    );
    accumDep = created;
  }

  return { depExpense, accumDep };
};

const listAssets = async ({ tenant, query = {} }) => {
  const { models, tenantId } = getModels(tenant);
  const filter = { tenantId };
  if (query.status && ["ACTIVE", "FULLY_DEPRECIATED", "DISPOSED"].includes(String(query.status).toUpperCase())) {
    filter.status = String(query.status).toUpperCase();
  }
  const assets = await models.FixedAsset.find(filter).sort({ purchaseDate: -1, assetCode: 1 }).lean();

  let totalCostPaise = 0;
  let totalAccumDepPaise = 0;
  let totalNbvPaise = 0;
  let monthlyEstimatePaise = 0;

  const enriched = assets.map((a) => {
    totalCostPaise += Number(a.purchaseCostPaise || 0);
    totalAccumDepPaise += Number(a.accumulatedDepreciationPaise || 0);
    totalNbvPaise += Number(a.netBookValuePaise || 0);
    const estMonthly = computeMonthlyDepPaise(a, 1);
    monthlyEstimatePaise += estMonthly;
    return { ...a, estimatedMonthlyDepPaise: estMonthly };
  });

  return {
    assets: enriched,
    summary: {
      assetCount: enriched.length,
      totalCostPaise,
      totalAccumDepPaise,
      totalNbvPaise,
      monthlyEstimatePaise,
    },
  };
};

const createAsset = async ({ tenant, userId, payload }) => {
  const { connection, models, tenantId } = getModels(tenant);
  const name = String(payload?.name || "").trim();
  if (!name) throw createError("Asset name is required");

  const purchaseDate = new Date(payload.purchaseDate);
  if (Number.isNaN(purchaseDate.getTime())) throw createError("Valid purchase date is required");

  const purchaseCostPaise = rupeesToPaise(payload.purchaseCost, "Purchase cost");
  if (purchaseCostPaise < 100) throw createError("Purchase cost must be at least ₹1");

  const salvageValuePaise = payload.salvageValue
    ? rupeesToPaise(payload.salvageValue, "Salvage value")
    : 0;
  if (salvageValuePaise >= purchaseCostPaise) {
    throw createError("Salvage value must be less than purchase cost");
  }

  const assetCode =
    String(payload.assetCode || "").trim().toUpperCase() ||
    (await getNextSequence("FA", tenantId.toString(), 4, { connection }));

  return models.FixedAsset.create({
    tenantId,
    assetCode,
    name,
    category: payload.category || "Computers & IT",
    purchaseDate,
    purchaseCostPaise,
    salvageValuePaise,
    usefulLifeYears: Math.max(1, Number(payload.usefulLifeYears) || 5),
    depreciationMethod: payload.depreciationMethod === "SLM" ? "SLM" : "WDV",
    depreciationRatePercent: Math.min(100, Math.max(0.1, Number(payload.depreciationRatePercent) || 40)),
    accumulatedDepreciationPaise: 0,
    netBookValuePaise: purchaseCostPaise,
    serialNumber: String(payload.serialNumber || "").trim(),
    location: String(payload.location || "").trim(),
    linkedPurchaseBillNumber: String(payload.linkedPurchaseBillNumber || "").trim(),
    notes: String(payload.notes || "").trim(),
    status: "ACTIVE",
    createdBy: userId,
    updatedBy: userId,
  });
};

const runDepreciation = async ({ tenant, userId, payload = {} }) => {
  const { connection, models, tenantId } = getModels(tenant);
  const months = Math.min(12, Math.max(1, Math.floor(Number(payload.months) || 1)));
  const postingDate = payload.postingDate ? new Date(payload.postingDate) : new Date();
  if (Number.isNaN(postingDate.getTime())) throw createError("Invalid posting date");
  const periodLabel =
    String(payload.periodLabel || "").trim() ||
    `${postingDate.toLocaleString("en-IN", { month: "short" })} ${postingDate.getFullYear()} (${months}m)`;

  const session = await connection.startSession();
  try {
    let summary = null;
    await session.withTransaction(async () => {
      const assets = await models.FixedAsset.find({ tenantId, status: "ACTIVE" }).session(session);
      if (!assets.length) throw createError("No active fixed assets to depreciate");

      const entries = [];
      let totalDepPaise = 0;

      for (const a of assets) {
        const dep = computeMonthlyDepPaise(a, months);
        if (dep > 0) {
          entries.push({ asset: a, dep });
          totalDepPaise += dep;
        }
      }

      if (totalDepPaise <= 0) {
        throw createError("All active assets are already down to salvage value");
      }

      const { depExpense, accumDep } = await ensureDepLedgers(models, tenantId, userId, session);
      const sourceId = new mongoose.Types.ObjectId();
      const sourceNumber = `DEP-${postingDate.toISOString().slice(0, 10)}`;

      const jv = await postJournal({
        tenant,
        connection,
        userId,
        postingDate,
        sourceType: "DEPRECIATION",
        sourceId,
        sourceNumber,
        narration: `Fixed asset depreciation for ${periodLabel} across ${entries.length} asset(s)`,
        lines: [
          {
            ledgerId: depExpense._id,
            debitPaise: totalDepPaise,
            creditPaise: 0,
            narration: `Depreciation Expense (${periodLabel})`,
          },
          {
            ledgerId: accumDep._id,
            debitPaise: 0,
            creditPaise: totalDepPaise,
            narration: `Accumulated Depreciation (${periodLabel})`,
          },
        ],
        session,
      });

      for (const { asset, dep } of entries) {
        asset.accumulatedDepreciationPaise = Number(asset.accumulatedDepreciationPaise || 0) + dep;
        asset.netBookValuePaise = Math.max(0, Number(asset.netBookValuePaise || 0) - dep);
        asset.lastDepreciationDate = postingDate;
        if (asset.netBookValuePaise <= Number(asset.salvageValuePaise || 0)) {
          asset.status = "FULLY_DEPRECIATED";
        }
        asset.history.push({
          periodLabel,
          date: postingDate,
          amountPaise: dep,
          journalNumber: jv.journalNumber,
        });
        asset.updatedBy = userId;
        await asset.save({ session });
      }

      summary = {
        assetsDepreciated: entries.length,
        totalDepreciationPaise: totalDepPaise,
        journalNumber: jv.journalNumber,
        periodLabel,
      };
    });
    return summary;
  } finally {
    await session.endSession();
  }
};

const disposeAsset = async ({ tenant, userId, id, payload = {} }) => {
  const { models, tenantId } = getModels(tenant);
  if (!mongoose.isObjectIdOrHexString(id)) throw createError("Invalid asset ID");
  const asset = await models.FixedAsset.findOne({ _id: id, tenantId });
  if (!asset) throw createError("Fixed asset not found", 404);
  if (asset.status === "DISPOSED") throw createError("Asset is already disposed");

  asset.status = "DISPOSED";
  asset.disposalDate = payload.disposalDate ? new Date(payload.disposalDate) : new Date();
  asset.disposalAmountPaise = payload.disposalAmount
    ? rupeesToPaise(payload.disposalAmount, "Disposal amount")
    : 0;
  asset.updatedBy = userId;
  await asset.save();
  return asset;
};

module.exports = { listAssets, createAsset, runDepreciation, disposeAsset };
