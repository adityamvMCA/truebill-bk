const mongoose = require("mongoose");
const {
  getReadyTenantConnection,
} = require("../../../tenancy/tenantConnectionManager");
const {
  getTenantAccountingModels,
} = require("../../../tenancy/tenantAccountingModels");
const { postJournal } = require("../journals/journal.service");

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

const escapeXml = (str) =>
  String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");

const formatTallyDate = (d) => {
  const dt = new Date(d);
  if (Number.isNaN(dt.getTime())) return "20260401";
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, "0");
  const day = String(dt.getDate()).padStart(2, "0");
  return `${y}${m}${day}`;
};

const computePeriodBalances = async (models, tenantId, startDate, endDate, excludeYearClosing = true) => {
  const start = new Date(startDate);
  const end = new Date(endDate);
  end.setHours(23, 59, 59, 999);

  const ledgers = await models.Ledger.find({
    tenantId,
    isActive: true,
    nature: { $in: ["INCOME", "EXPENSE"] },
  })
    .select("_id code name nature normalBalance")
    .lean();
  const ledgerMap = new Map(ledgers.map((l) => [String(l._id), l]));
  const ids = ledgers.map((l) => l._id);

  const match = {
    tenantId: new mongoose.Types.ObjectId(tenantId),
    postingDate: { $gte: start, $lte: end },
  };
  if (excludeYearClosing) {
    match.sourceType = { $ne: "YEAR_CLOSING" };
  }

  const agg = ids.length
    ? await models.Journal.aggregate([
        { $match: match },
        { $unwind: "$lines" },
        { $match: { "lines.ledgerId": { $in: ids } } },
        {
          $group: {
            _id: "$lines.ledgerId",
            debitPaise: { $sum: "$lines.debitPaise" },
            creditPaise: { $sum: "$lines.creditPaise" },
          },
        },
      ])
    : [];

  const incomeLines = [];
  const expenseLines = [];
  let totalIncomePaise = 0;
  let totalExpensePaise = 0;

  for (const row of agg) {
    const ledger = ledgerMap.get(String(row._id));
    if (!ledger) continue;
    const netCredit = Number(row.creditPaise || 0) - Number(row.debitPaise || 0);
    const netDebit = Number(row.debitPaise || 0) - Number(row.creditPaise || 0);

    if (ledger.nature === "INCOME" && netCredit !== 0) {
      totalIncomePaise += netCredit;
      incomeLines.push({ ...ledger, amountPaise: netCredit });
    } else if (ledger.nature === "EXPENSE" && netDebit !== 0) {
      totalExpensePaise += netDebit;
      expenseLines.push({ ...ledger, amountPaise: netDebit });
    }
  }

  return {
    incomeLines,
    expenseLines,
    totalIncomePaise,
    totalExpensePaise,
    netProfitOrLossPaise: totalIncomePaise - totalExpensePaise,
  };
};

const getStatusAndPreview = async ({ tenant, query = {} }) => {
  const { models, tenantId } = getModels(tenant);
  const now = new Date();
  const fyStartYear = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
  const startDate = query.startDate || `${fyStartYear}-04-01`;
  const endDate = query.endDate || `${fyStartYear + 1}-03-31`;

  const [locks, equityLedgers, preview] = await Promise.all([
    models.FiscalPeriodLock.find({ tenantId }).sort({ startDate: -1 }).lean(),
    models.Ledger.find({ tenantId, nature: "EQUITY", isActive: true })
      .select("_id code name currentBalance currentBalanceType")
      .lean(),
    computePeriodBalances(models, tenantId, startDate, endDate, true),
  ]);

  return {
    fiscalYear: `${fyStartYear}-${String(fyStartYear + 1).slice(-2)}`,
    startDate,
    endDate,
    locks,
    equityLedgers,
    preview,
  };
};

const ensureRetainedEarningsLedger = async (models, tenantId, userId, requestedId, session) => {
  if (requestedId && mongoose.isObjectIdOrHexString(requestedId)) {
    const existing = await models.Ledger.findOne({ _id: requestedId, tenantId, isActive: true })
      .session(session)
      .lean();
    if (existing) return existing;
  }

  let ledger = await models.Ledger.findOne({
    tenantId,
    nature: "EQUITY",
    isActive: true,
  }).session(session);

  if (!ledger) {
    let eqGroup = await models.LedgerGroup.findOne({ tenantId, nature: "EQUITY" })
      .session(session)
      .lean();
    if (!eqGroup) {
      const [grp] = await models.LedgerGroup.create(
        [{ tenantId, name: "Capital Account", code: "CAPITAL", nature: "EQUITY", description: "Owner Capital & Retained Earnings" }],
        { session },
      );
      eqGroup = grp;
    }
    const [created] = await models.Ledger.create(
      [
        {
          tenantId,
          ledgerGroupId: eqGroup._id,
          code: "RETAINED-EARNINGS",
          name: "Retained Earnings / Profit & Loss A/c",
          type: "ACCOUNT",
          nature: "EQUITY",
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
    ledger = created;
  }
  return ledger;
};

const closeFinancialYear = async ({ tenant, userId, payload = {} }) => {
  const { connection, models, tenantId } = getModels(tenant);
  const fiscalYear = String(payload.fiscalYear || "").trim();
  if (!fiscalYear) throw createError("Fiscal year label (e.g. 2025-26) is required");

  const startDate = new Date(payload.startDate);
  const endDate = new Date(payload.endDate);
  if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime()) || endDate < startDate) {
    throw createError("Valid financial year start and end dates are required");
  }

  const existingLock = await models.FiscalPeriodLock.findOne({ tenantId, fiscalYear }).lean();
  if (existingLock) {
    throw createError(`Financial year ${fiscalYear} is already closed (${existingLock.closingJournalNumber || "Locked"})`, 409);
  }

  const session = await connection.startSession();
  try {
    let result = null;
    await session.withTransaction(async () => {
      const preview = await computePeriodBalances(models, tenantId, startDate, endDate, true);
      const equityLedger = await ensureRetainedEarningsLedger(
        models,
        tenantId,
        userId,
        payload.retainedEarningsLedgerId,
        session,
      );

      const lines = [];
      for (const inc of preview.incomeLines) {
        if (inc.amountPaise > 0) {
          lines.push({ ledgerId: inc._id, debitPaise: inc.amountPaise, creditPaise: 0, narration: `Close ${inc.name}` });
        } else if (inc.amountPaise < 0) {
          lines.push({ ledgerId: inc._id, debitPaise: 0, creditPaise: Math.abs(inc.amountPaise), narration: `Close ${inc.name}` });
        }
      }
      for (const exp of preview.expenseLines) {
        if (exp.amountPaise > 0) {
          lines.push({ ledgerId: exp._id, debitPaise: 0, creditPaise: exp.amountPaise, narration: `Close ${exp.name}` });
        } else if (exp.amountPaise < 0) {
          lines.push({ ledgerId: exp._id, debitPaise: Math.abs(exp.amountPaise), creditPaise: 0, narration: `Close ${exp.name}` });
        }
      }

      const net = preview.netProfitOrLossPaise;
      let closingJournalNumber = "";
      if (lines.length > 0 && net !== 0) {
        if (net > 0) {
          lines.push({
            ledgerId: equityLedger._id,
            debitPaise: 0,
            creditPaise: net,
            narration: `Net profit transferred for FY ${fiscalYear}`,
          });
        } else {
          lines.push({
            ledgerId: equityLedger._id,
            debitPaise: Math.abs(net),
            creditPaise: 0,
            narration: `Net loss transferred for FY ${fiscalYear}`,
          });
        }

        const lockId = new mongoose.Types.ObjectId();
        const jv = await postJournal({
          tenant,
          connection,
          userId,
          postingDate: endDate,
          sourceType: "YEAR_CLOSING",
          sourceId: lockId,
          sourceNumber: `YC-${fiscalYear}`,
          narration: `Financial year closing entry for FY ${fiscalYear}`,
          lines,
          session,
        });
        closingJournalNumber = jv.journalNumber;
      }

      const [lock] = await models.FiscalPeriodLock.create(
        [
          {
            tenantId,
            fiscalYear,
            startDate,
            endDate,
            isClosed: true,
            closedAt: new Date(),
            closedBy: userId,
            retainedEarningsLedgerId: equityLedger._id,
            closingJournalNumber,
            totalIncomePaise: preview.totalIncomePaise,
            totalExpensePaise: preview.totalExpensePaise,
            netProfitOrLossPaise: net,
            notes: String(payload.notes || "").trim(),
          },
        ],
        { session },
      );

      result = lock;
    });
    return result;
  } finally {
    await session.endSession();
  }
};

const exportTallyXml = async ({ tenant, fromDate, toDate }) => {
  const { models, tenantId } = getModels(tenant);
  const companyName = escapeXml(tenant.companyName || tenant.name || "TrustIQ Company");

  const start = fromDate ? new Date(fromDate) : new Date(new Date().getFullYear(), 3, 1);
  const end = toDate ? new Date(toDate) : new Date();
  end.setHours(23, 59, 59, 999);

  const [groups, ledgers, journals] = await Promise.all([
    models.LedgerGroup.find({ tenantId }).lean(),
    models.Ledger.find({ tenantId, isActive: true }).lean(),
    models.Journal.find({ tenantId, postingDate: { $gte: start, $lte: end } })
      .sort({ postingDate: 1 })
      .lean(),
  ]);

  const groupMap = new Map(groups.map((g) => [String(g._id), g.name]));
  const natureFallbackGroup = {
    ASSET: "Current Assets",
    LIABILITY: "Current Liabilities",
    INCOME: "Direct Incomes",
    EXPENSE: "Indirect Expenses",
    EQUITY: "Capital Account",
  };

  const ledgerXml = ledgers
    .map((l) => {
      const parent = escapeXml(groupMap.get(String(l.ledgerGroupId)) || natureFallbackGroup[l.nature] || "Suspense A/c");
      const ob = Number(l.openingBalance || 0);
      const signedOb = l.openingBalanceType === "DEBIT" ? -ob : ob;
      return `      <TALLYMESSAGE xmlns:UDF="TallyUDF">
        <LEDGER NAME="${escapeXml(l.name)}" RESERVEDNAME="">
          <NAME>${escapeXml(l.name)}</NAME>
          <PARENT>${parent}</PARENT>
          <OPENINGBALANCE>${signedOb.toFixed(2)}</OPENINGBALANCE>
        </LEDGER>
      </TALLYMESSAGE>`;
    })
    .join("\n");

  const voucherTypeOf = (src) => {
    if (src === "SALES_INVOICE") return "Sales";
    if (src === "PURCHASE_BILL") return "Purchase";
    if (src === "CUSTOMER_RECEIPT") return "Receipt";
    if (src === "SUPPLIER_PAYMENT") return "Payment";
    if (src === "CREDIT_NOTE" || src === "SALES_RETURN") return "Credit Note";
    if (src === "DEBIT_NOTE" || src === "PURCHASE_RETURN") return "Debit Note";
    return "Journal";
  };

  const voucherXml = journals
    .map((j) => {
      const tDate = formatTallyDate(j.postingDate);
      const vType = voucherTypeOf(j.sourceType);
      const entries = (j.lines || [])
        .map((ln) => {
          const isDebit = Number(ln.debitPaise || 0) > 0;
          const rupees = ((isDebit ? ln.debitPaise : ln.creditPaise) / 100).toFixed(2);
          const amount = isDebit ? `-${rupees}` : rupees;
          return `          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>${escapeXml(ln.ledgerName)}</LEDGERNAME>
            <ISDEEMEDPOSITIVE>${isDebit ? "Yes" : "No"}</ISDEEMEDPOSITIVE>
            <AMOUNT>${amount}</AMOUNT>
          </ALLLEDGERENTRIES.LIST>`;
        })
        .join("\n");

      return `      <TALLYMESSAGE xmlns:UDF="TallyUDF">
        <VOUCHER VCHTYPE="${vType}" ACTION="Create">
          <DATE>${tDate}</DATE>
          <VOUCHERTYPENAME>${vType}</VOUCHERTYPENAME>
          <VOUCHERNUMBER>${escapeXml(j.journalNumber)}</VOUCHERNUMBER>
          <REFERENCE>${escapeXml(j.sourceNumber || j.journalNumber)}</REFERENCE>
          <NARRATION>${escapeXml(j.narration || j.sourceNumber || "")}</NARRATION>
${entries}
        </VOUCHER>
      </TALLYMESSAGE>`;
    })
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<ENVELOPE>
  <HEADER>
    <TALLYREQUEST>Import Data</TALLYREQUEST>
  </HEADER>
  <BODY>
    <IMPORTDATA>
      <REQUESTDESC>
        <REPORTNAME>All Masters and Vouchers</REPORTNAME>
        <STATICVARIABLES>
          <SVCURRENTCOMPANY>${companyName}</SVCURRENTCOMPANY>
        </STATICVARIABLES>
      </REQUESTDESC>
      <REQUESTDATA>
${ledgerXml}
${voucherXml}
      </REQUESTDATA>
    </IMPORTDATA>
  </BODY>
</ENVELOPE>`;
};

const exportCaAuditPack = async ({ tenant, fromDate, toDate }) => {
  const { models, tenantId } = getModels(tenant);
  const start = fromDate ? new Date(fromDate) : new Date(new Date().getFullYear(), 3, 1);
  const end = toDate ? new Date(toDate) : new Date();
  end.setHours(23, 59, 59, 999);

  const [ledgers, journalsCount, salesAgg, purchaseAgg, locks] = await Promise.all([
    models.Ledger.find({ tenantId, isActive: true })
      .select("code name nature openingBalance openingBalanceType currentBalance currentBalanceType")
      .sort({ nature: 1, name: 1 })
      .lean(),
    models.Journal.countDocuments({ tenantId, postingDate: { $gte: start, $lte: end } }),
    models.SalesInvoice.aggregate([
      {
        $match: {
          tenantId: new mongoose.Types.ObjectId(tenantId),
          status: "POSTED",
          isDeleted: { $ne: true },
          invoiceDate: { $gte: start, $lte: end },
        },
      },
      {
        $group: {
          _id: null,
          count: { $sum: 1 },
          taxablePaise: { $sum: "$taxableAmountPaise" },
          totalPaise: { $sum: "$totalAmountPaise" },
          cgstPaise: { $sum: "$cgstAmountPaise" },
          sgstPaise: { $sum: "$sgstAmountPaise" },
          igstPaise: { $sum: "$igstAmountPaise" },
        },
      },
    ]),
    models.PurchaseBill.aggregate([
      {
        $match: {
          tenantId: new mongoose.Types.ObjectId(tenantId),
          status: "POSTED",
          isDeleted: { $ne: true },
          billDate: { $gte: start, $lte: end },
        },
      },
      {
        $group: {
          _id: null,
          count: { $sum: 1 },
          taxablePaise: { $sum: "$taxableAmountPaise" },
          totalPaise: { $sum: "$totalAmountPaise" },
        },
      },
    ]),
    models.FiscalPeriodLock.find({ tenantId }).lean(),
  ]);

  const pnl = await computePeriodBalances(models, tenantId, start, end, true);

  return {
    generatedAt: new Date().toISOString(),
    company: tenant.companyName || tenant.name,
    period: { from: start.toISOString().slice(0, 10), to: end.toISOString().slice(0, 10) },
    journalsCount,
    trialBalanceLedgers: ledgers,
    profitAndLoss: pnl,
    salesSummary: salesAgg[0] || { count: 0, taxablePaise: 0, totalPaise: 0, cgstPaise: 0, sgstPaise: 0, igstPaise: 0 },
    purchaseSummary: purchaseAgg[0] || { count: 0, taxablePaise: 0, totalPaise: 0 },
    closedFiscalYears: locks,
  };
};

module.exports = {
  getStatusAndPreview,
  closeFinancialYear,
  exportTallyXml,
  exportCaAuditPack,
};
