const mongoose = require("mongoose");
const {
  getReadyTenantConnection,
} = require("../../../tenancy/tenantConnectionManager");
const {
  getTenantAccountingModels,
} = require("../../../tenancy/tenantAccountingModels");
const {
  postJournal,
  rupeesToPaise,
} = require("../journals/journal.service");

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

const listCheques = async ({ tenant, query = {} }) => {
  const { models, tenantId } = getModels(tenant);
  const filter = { tenantId };

  if (query.chequeType && ["RECEIVED", "ISSUED"].includes(String(query.chequeType).toUpperCase())) {
    filter.chequeType = String(query.chequeType).toUpperCase();
  }
  if (
    query.status &&
    ["PENDING", "DEPOSITED", "CLEARED", "BOUNCED", "CANCELLED"].includes(
      String(query.status).toUpperCase(),
    )
  ) {
    filter.status = String(query.status).toUpperCase();
  }
  if (query.search) {
    const rx = new RegExp(
      String(query.search).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      "i",
    );
    filter.$or = [{ chequeNumber: rx }, { partyName: rx }, { bankName: rx }];
  }

  const cheques = await models.ChequeRecord.find(filter)
    .sort({ chequeDate: 1, createdAt: -1 })
    .lean();

  const now = new Date();
  const weekAhead = new Date(now.getTime() + 7 * 86400000);

  let pendingReceivablePaise = 0;
  let pendingPayablePaise = 0;
  let dueThisWeekCount = 0;
  let bouncedCount = 0;

  for (const chq of cheques) {
    const isPending = ["PENDING", "DEPOSITED"].includes(chq.status);
    if (isPending && chq.chequeType === "RECEIVED") {
      pendingReceivablePaise += Number(chq.amountPaise || 0);
    }
    if (isPending && chq.chequeType === "ISSUED") {
      pendingPayablePaise += Number(chq.amountPaise || 0);
    }
    if (isPending && new Date(chq.chequeDate) <= weekAhead) {
      dueThisWeekCount += 1;
    }
    if (chq.status === "BOUNCED") {
      bouncedCount += 1;
    }
  }

  return {
    cheques,
    summary: {
      pendingReceivablePaise,
      pendingPayablePaise,
      dueThisWeekCount,
      bouncedCount,
    },
  };
};

const createCheque = async ({ tenant, userId, payload }) => {
  const { models, tenantId } = getModels(tenant);
  const chequeType = String(payload?.chequeType || "RECEIVED").toUpperCase();
  if (!["RECEIVED", "ISSUED"].includes(chequeType)) {
    throw createError("chequeType must be RECEIVED or ISSUED");
  }
  const chequeNumber = String(payload?.chequeNumber || "").trim();
  if (!chequeNumber) throw createError("Cheque number is required");

  const chequeDate = new Date(payload.chequeDate);
  if (Number.isNaN(chequeDate.getTime())) throw createError("Valid cheque date is required");

  const amountPaise = rupeesToPaise(payload.amount, "Cheque amount");
  if (amountPaise <= 0) throw createError("Cheque amount must be greater than zero");

  const partyType = chequeType === "RECEIVED" ? "CUSTOMER" : "SUPPLIER";
  if (!mongoose.isObjectIdOrHexString(payload.partyId)) {
    throw createError("Select a valid party");
  }

  let party = null;
  if (partyType === "CUSTOMER") {
    party = await models.Customer.findOne({ _id: payload.partyId, tenantId })
      .select("customerName ledgerId")
      .lean();
  } else {
    party = await models.Supplier.findOne({ _id: payload.partyId, tenantId })
      .select("supplierName ledgerId")
      .lean();
  }
  if (!party) throw createError("Selected customer or supplier not found", 404);

  let bankAccountId = null;
  let bankName = String(payload.bankName || "").trim();
  let branchName = String(payload.branchName || "").trim();
  if (payload.bankAccountId && mongoose.isObjectIdOrHexString(payload.bankAccountId)) {
    const bank = await models.Bank.findOne({ _id: payload.bankAccountId, tenantId }).lean();
    if (bank) {
      bankAccountId = bank._id;
      if (!bankName) bankName = bank.bankName || bank.accountName;
      if (!branchName) branchName = bank.branchName || "";
    }
  }

  return models.ChequeRecord.create({
    tenantId,
    chequeType,
    chequeNumber,
    chequeDate,
    receivedOrIssuedDate: payload.receivedOrIssuedDate
      ? new Date(payload.receivedOrIssuedDate)
      : new Date(),
    bankName,
    branchName,
    bankAccountId,
    partyType,
    partyId: party._id,
    partyName: party.customerName || party.supplierName,
    partyLedgerId: party.ledgerId || null,
    amountPaise,
    status: "PENDING",
    linkedDocNumber: String(payload.linkedDocNumber || "").trim(),
    notes: String(payload.notes || "").trim(),
    createdBy: userId,
    updatedBy: userId,
  });
};

const depositCheque = async ({ tenant, userId, id, payload = {} }) => {
  const { models, tenantId } = getModels(tenant);
  if (!mongoose.isObjectIdOrHexString(id)) throw createError("Invalid cheque ID");
  const doc = await models.ChequeRecord.findOne({ _id: id, tenantId });
  if (!doc) throw createError("Cheque record not found", 404);
  if (doc.status !== "PENDING") {
    throw createError("Only PENDING cheques can be marked as deposited");
  }

  if (payload.bankAccountId && mongoose.isObjectIdOrHexString(payload.bankAccountId)) {
    doc.bankAccountId = payload.bankAccountId;
  }
  doc.status = "DEPOSITED";
  doc.depositedDate = payload.depositedDate ? new Date(payload.depositedDate) : new Date();
  doc.updatedBy = userId;
  await doc.save();
  return doc;
};

const clearCheque = async ({ tenant, userId, id, payload = {} }) => {
  const { connection, models, tenantId } = getModels(tenant);
  if (!mongoose.isObjectIdOrHexString(id)) throw createError("Invalid cheque ID");

  const session = await connection.startSession();
  try {
    let cleared = null;
    await session.withTransaction(async () => {
      const doc = await models.ChequeRecord.findOne({ _id: id, tenantId }).session(session);
      if (!doc) throw createError("Cheque record not found", 404);
      if (!["PENDING", "DEPOSITED"].includes(doc.status)) {
        throw createError(`Cannot clear cheque in status ${doc.status}`);
      }

      const bankId = payload.bankAccountId || doc.bankAccountId;
      if (!bankId || !mongoose.isObjectIdOrHexString(bankId)) {
        throw createError("Select a company Bank account to clear this cheque into accounts");
      }
      const bank = await models.Bank.findOne({ _id: bankId, tenantId, isDeleted: { $ne: true } })
        .session(session)
        .lean();
      if (!bank?.ledgerId) {
        throw createError("Selected bank account does not have a linked accounting ledger", 409);
      }

      let partyLedgerId = doc.partyLedgerId;
      if (!partyLedgerId) {
        const PartyModel = doc.partyType === "CUSTOMER" ? models.Customer : models.Supplier;
        const p = await PartyModel.findOne({ _id: doc.partyId, tenantId }).session(session).lean();
        partyLedgerId = p?.ledgerId || null;
      }
      if (!partyLedgerId) {
        throw createError("Party accounting ledger not found for this cheque", 409);
      }

      const clearanceDate = payload.clearedDate ? new Date(payload.clearedDate) : new Date();
      const amountPaise = Number(doc.amountPaise);

      const lines =
        doc.chequeType === "RECEIVED"
          ? [
              {
                ledgerId: bank.ledgerId,
                debitPaise: amountPaise,
                creditPaise: 0,
                narration: `Cheque #${doc.chequeNumber} cleared from ${doc.partyName}`,
              },
              {
                ledgerId: partyLedgerId,
                debitPaise: 0,
                creditPaise: amountPaise,
                narration: `Cheque #${doc.chequeNumber} realization`,
              },
            ]
          : [
              {
                ledgerId: partyLedgerId,
                debitPaise: amountPaise,
                creditPaise: 0,
                narration: `Issued cheque #${doc.chequeNumber} cleared to ${doc.partyName}`,
              },
              {
                ledgerId: bank.ledgerId,
                debitPaise: 0,
                creditPaise: amountPaise,
                narration: `Issued cheque #${doc.chequeNumber} paid`,
              },
            ];

      const jv = await postJournal({
        tenant,
        connection,
        userId,
        postingDate: clearanceDate,
        sourceType: "PDC_CLEARANCE",
        sourceId: doc._id,
        sourceNumber: `CHQ-${doc.chequeNumber}`,
        narration: `Cheque #${doc.chequeNumber} (${doc.chequeType}) cleared for ${doc.partyName}`,
        lines,
        session,
      });

      doc.bankAccountId = bank._id;
      doc.status = "CLEARED";
      doc.clearedDate = clearanceDate;
      doc.journalVoucherNumber = jv.journalNumber;
      doc.updatedBy = userId;
      await doc.save({ session });
      cleared = doc;
    });
    return cleared;
  } finally {
    await session.endSession();
  }
};

const bounceCheque = async ({ tenant, userId, id, payload = {} }) => {
  const { models, tenantId } = getModels(tenant);
  if (!mongoose.isObjectIdOrHexString(id)) throw createError("Invalid cheque ID");
  const doc = await models.ChequeRecord.findOne({ _id: id, tenantId });
  if (!doc) throw createError("Cheque record not found", 404);
  if (!["PENDING", "DEPOSITED"].includes(doc.status)) {
    throw createError(`Cannot mark cheque in status ${doc.status} as bounced`);
  }

  doc.status = "BOUNCED";
  doc.bouncedDate = payload.bouncedDate ? new Date(payload.bouncedDate) : new Date();
  doc.bounceReason = String(payload.bounceReason || "Insufficient funds / dishonoured").trim();
  doc.bounceChargesPaise = payload.bounceCharges
    ? rupeesToPaise(payload.bounceCharges, "Bounce charges")
    : 0;
  doc.updatedBy = userId;
  await doc.save();
  return doc;
};

const cancelCheque = async ({ tenant, userId, id }) => {
  const { models, tenantId } = getModels(tenant);
  if (!mongoose.isObjectIdOrHexString(id)) throw createError("Invalid cheque ID");
  const doc = await models.ChequeRecord.findOne({ _id: id, tenantId });
  if (!doc) throw createError("Cheque record not found", 404);
  if (!["PENDING", "DEPOSITED"].includes(doc.status)) {
    throw createError("Only PENDING or DEPOSITED cheques can be cancelled");
  }
  doc.status = "CANCELLED";
  doc.updatedBy = userId;
  await doc.save();
  return doc;
};

module.exports = {
  listCheques,
  createCheque,
  depositCheque,
  clearCheque,
  bounceCheque,
  cancelCheque,
};
