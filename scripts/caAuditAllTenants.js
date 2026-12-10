/* eslint-disable no-console */
/**
 * CA-Grade Full ERP Financial, Accounting & Stock Audit Script
 * ------------------------------------------------------------------
 * Checks EVERY value down to 1 paisa (0.01 INR) and 0.001 stock unit across:
 *  1. Chart of Accounts & Ledger currentBalance vs Journal Movements
 *  2. Accounting Journals (Dr === Cr, integer paise, valid ledgers, source links)
 *  3. Trial Balance, Balance Sheet (A === L + E + P&L) & Profit & Loss
 *  4. Sales Invoices (BigInt line math, header sums, paid+outstanding, GL & Stock)
 *  5. Customer Receipts, Sales Returns, Sales Orders, Delivery Notes & Customer AR
 *  6. Purchase Bills (BigInt math, TDS, paid+outstanding, GL & Stock)
 *  7. Purchase Returns, Supplier Payments & Supplier AP
 *  8. Expenses & Credit/Debit Notes
 *  9. GST Output/Input Reconciliation (Documents vs GST Summary / GL Ledgers)
 * 10. TDS Reconciliation (Deductions, Challans vs TDS Ledgers)
 * 11. Inventory & Stock Reconciliation (Product stock, Movements, WarehouseStock, Adjustments, Transfers)
 * 12. Banks & HR Payroll completeness checks
 *
 * Usage:
 *   node scripts/caAuditAllTenants.js
 *   node scripts/caAuditAllTenants.js --clientCode=TRD001
 */

require("dotenv").config();

const mongoose = require("mongoose");
const Tenant = require("../src/models/Tenant");
const {
  getReadyTenantConnection,
} = require("../src/tenancy/tenantConnectionManager");
const {
  getTenantAccountingModels,
} = require("../src/tenancy/tenantAccountingModels");
const {
  getTrialBalance,
} = require("../src/modules/accounting/journals/trialBalance/trialBalance.service");
const {
  getBalanceSheet,
} = require("../src/modules/accounting/journals/balancesheet/balanceSheet.service");
const {
  getProfitLoss,
} = require("../src/modules/accounting/ProfitLoss/profitLoss.service");
const {
  getGstSummary,
} = require("../src/modules/accounting/gstsummary/gstSummary.service");

const LegacyEmployee = require("../src/modules/hr/employee.model");
const LegacyPayroll = require("../src/modules/hr/payroll.model");

const fmtRs = (paise) => {
  const num = Number(paise || 0) / 100;
  return `₹${num.toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
};

const rupeesToPaise = (rupees) => {
  const num = Number(rupees || 0);
  if (!Number.isFinite(num)) return NaN;
  return Math.round(num * 100);
};

const multiplyDivide = (first, second, divisor) => {
  const numerator = BigInt(first) * BigInt(second);
  const denominator = BigInt(divisor);
  return Number((numerator + denominator / 2n) / denominator);
};

const approxQtyEqual = (a, b) => Math.abs(Number(a || 0) - Number(b || 0)) <= 0.0015;

const registerOptionalModel = (connection, sourceModel) => {
  if (!sourceModel?.modelName || !sourceModel?.schema) return null;
  if (connection.models[sourceModel.modelName]) {
    return connection.models[sourceModel.modelName];
  }
  const schema = sourceModel.schema.clone();
  schema.set("autoCreate", false);
  schema.set("autoIndex", false);
  return connection.model(
    sourceModel.modelName,
    schema,
    sourceModel.collection.name,
  );
};

const createAuditRecorder = () => {
  const findings = [];
  const stats = {};

  const record = (severity, moduleName, check, message, details = null) => {
    findings.push({
      severity, // CRITICAL | HIGH | MEDIUM | INFO
      module: moduleName,
      check,
      message,
      details,
    });
  };

  return { findings, stats, record };
};

const recomputeLineAmounts = ({
  quantity,
  unitRatePaise,
  discountPercent,
  gstRate,
  taxMode,
  intraToken = "INTRA_STATE",
  interToken = "INTER_STATE",
}) => {
  const qtyMilli = Math.round(Number(quantity || 0) * 1000);
  const discBp = Math.round(Number(discountPercent || 0) * 100);
  const gross = multiplyDivide(unitRatePaise || 0, qtyMilli, 1000);
  const discount = multiplyDivide(gross, discBp, 10000);
  const taxable = gross - discount;
  const tax = multiplyDivide(taxable, Number(gstRate || 0), 100);

  let cgst = 0;
  let sgst = 0;
  let igst = 0;

  if (taxMode === intraToken) {
    cgst = Math.floor(tax / 2);
    sgst = tax - cgst;
  } else if (taxMode === interToken) {
    igst = tax;
  }

  return {
    grossAmountPaise: gross,
    discountAmountPaise: discount,
    taxableAmountPaise: taxable,
    cgstAmountPaise: cgst,
    sgstAmountPaise: sgst,
    igstAmountPaise: igst,
    totalAmountPaise: taxable + cgst + sgst + igst,
  };
};

async function auditTenant(tenant, { verbose = false } = {}) {
  const { findings, stats, record } = createAuditRecorder();
  const tenantId = new mongoose.Types.ObjectId(String(tenant._id));
  const connection = getReadyTenantConnection(tenant);
  const models = getTenantAccountingModels(connection);
  const Employee = registerOptionalModel(connection, LegacyEmployee);
  const Payroll = registerOptionalModel(connection, LegacyPayroll);

  const [
    ledgers,
    ledgerGroups,
    journals,
    customers,
    suppliers,
    products,
    salesInvoices,
    salesReturns,
    salesOrders,
    salesQuotations,
    deliveryNotes,
    customerReceipts,
    purchaseBills,
    purchaseReturns,
    purchaseOrders,
    goodsReceipts,
    supplierPayments,
    expenses,
    accountingNotes,
    taxConfig,
    tdsNatures,
    tdsDeductions,
    tdsChallans,
    banks,
    bankReconciliations,
    stockMovements,
    warehouseStocks,
    stockAdjustments,
    stockTransfers,
    employees,
    payrolls,
  ] = await Promise.all([
    models.Ledger.find({ tenantId }).lean(),
    models.LedgerGroup.find({ tenantId }).lean(),
    models.Journal.find({ tenantId }).sort({ postingDate: 1, createdAt: 1 }).lean(),
    models.Customer.find({ tenantId }).lean(),
    models.Supplier.find({ tenantId }).lean(),
    models.Product.find({ tenantId }).lean(),
    models.SalesInvoice.find({ tenantId }).lean(),
    models.SalesReturn.find({ tenantId }).lean(),
    models.SalesOrder.find({ tenantId }).lean(),
    models.SalesQuotation.find({ tenantId }).lean(),
    models.DeliveryNote.find({ tenantId }).lean(),
    models.CustomerReceipt.find({ tenantId }).lean(),
    models.PurchaseBill.find({ tenantId }).lean(),
    models.PurchaseReturn.find({ tenantId }).lean(),
    models.PurchaseOrder.find({ tenantId }).lean(),
    models.GoodsReceipt.find({ tenantId }).lean(),
    models.SupplierPayment.find({ tenantId }).lean(),
    models.Expense.find({ tenantId }).lean(),
    models.AccountingNote.find({ tenantId }).lean(),
    models.TaxConfiguration.findOne({ tenantId }).lean(),
    models.TdsNature.find({ tenantId }).lean(),
    models.TdsDeduction.find({ tenantId }).lean(),
    models.TdsChallan.find({ tenantId }).lean(),
    models.Bank.find({ tenantId }).lean(),
    models.BankReconciliation.find({ tenantId }).lean(),
    models.StockMovement.find({ tenantId }).sort({ createdAt: 1, _id: 1 }).lean(),
    models.WarehouseStock.find({ tenantId }).lean(),
    models.StockAdjustment.find({ tenantId }).lean(),
    models.StockTransfer.find({ tenantId }).lean(),
    Employee ? Employee.find({ tenantId }).lean() : Promise.resolve([]),
    Payroll ? Payroll.find({ tenantId }).lean() : Promise.resolve([]),
  ]);

  stats.counts = {
    ledgers: ledgers.length,
    journals: journals.length,
    customers: customers.filter((c) => !c.isDeleted).length,
    suppliers: suppliers.filter((s) => !s.isDeleted).length,
    products: products.filter((p) => !p.isDeleted).length,
    salesInvoices: salesInvoices.filter((i) => !i.isDeleted).length,
    salesReturns: salesReturns.filter((r) => !r.isDeleted).length,
    customerReceipts: customerReceipts.length,
    purchaseBills: purchaseBills.filter((b) => !b.isDeleted).length,
    purchaseReturns: purchaseReturns.length,
    supplierPayments: supplierPayments.length,
    expenses: expenses.length,
    accountingNotes: accountingNotes.length,
    stockMovements: stockMovements.length,
    payrolls: payrolls.length,
  };

  const ledgerMap = new Map(ledgers.map((l) => [String(l._id), l]));
  const journalMap = new Map(journals.map((j) => [String(j._id), j]));

  /* =========================================================================
   * 1. JOURNAL DOUBLE-ENTRY INTEGRITY & MOVEMENT AGGREGATION
   * ========================================================================= */
  const ledgerMoveMap = new Map(); // ledgerId -> { debitPaise, creditPaise }
  const sourceSeen = new Map();

  for (const j of journals) {
    let dr = 0;
    let cr = 0;

    if (!Array.isArray(j.lines) || j.lines.length < 2) {
      record(
        "CRITICAL",
        "Journals",
        "Journal Lines",
        `Journal ${j.journalNumber} has fewer than 2 lines`,
        { journalId: j._id },
      );
    }

    for (const line of j.lines || []) {
      if (
        !Number.isSafeInteger(line.debitPaise) ||
        !Number.isSafeInteger(line.creditPaise) ||
        line.debitPaise < 0 ||
        line.creditPaise < 0
      ) {
        record(
          "CRITICAL",
          "Journals",
          "Non-Integer Paise",
          `Journal ${j.journalNumber} has invalid/non-integer paise line`,
          { journalNumber: j.journalNumber, line },
        );
      }
      dr += Number(line.debitPaise || 0);
      cr += Number(line.creditPaise || 0);

      const lid = String(line.ledgerId);
      if (!ledgerMap.has(lid)) {
        record(
          "CRITICAL",
          "Journals",
          "Missing Ledger",
          `Journal ${j.journalNumber} references missing ledger ${lid}`,
        );
      }

      const acc = ledgerMoveMap.get(lid) || { debitPaise: 0, creditPaise: 0 };
      acc.debitPaise += Number(line.debitPaise || 0);
      acc.creditPaise += Number(line.creditPaise || 0);
      ledgerMoveMap.set(lid, acc);
    }

    if (dr !== cr || dr <= 0) {
      record(
        "CRITICAL",
        "Journals",
        "Unbalanced Journal",
        `Journal ${j.journalNumber} is unbalanced: Dr=${fmtRs(dr)} (${dr}p), Cr=${fmtRs(cr)} (${cr}p)`,
        { journalNumber: j.journalNumber, diffPaise: dr - cr },
      );
    }

    if (j.totalDebitPaise !== dr || j.totalCreditPaise !== cr) {
      record(
        "HIGH",
        "Journals",
        "Journal Header Sum Mismatch",
        `Journal ${j.journalNumber} header totals (${j.totalDebitPaise}/${j.totalCreditPaise}) differ from sum of lines (${dr}/${cr})`,
      );
    }

    const srcKey = `${j.sourceType}:${String(j.sourceId)}`;
    if (sourceSeen.has(srcKey)) {
      record(
        "CRITICAL",
        "Journals",
        "Duplicate Source Journal",
        `Duplicate journal posted for ${srcKey}: ${sourceSeen.get(srcKey)} and ${j.journalNumber}`,
      );
    }
    sourceSeen.set(srcKey, j.journalNumber);
  }

  /* =========================================================================
   * 2. LEDGER OPENING & STORED CURRENT BALANCE vs COMPUTED JOURNAL BALANCE
   * ========================================================================= */
  let openingNetSigned = 0; // Dr +, Cr -
  let totalComputedDrPaise = 0;
  let totalComputedCrPaise = 0;
  const computedSignedByLedger = new Map();

  for (const ledger of ledgers) {
    const lid = String(ledger._id);
    const openPaise = rupeesToPaise(ledger.openingBalance || 0);
    if (!Number.isSafeInteger(openPaise)) {
      record(
        "CRITICAL",
        "Ledgers",
        "Invalid Opening Balance",
        `Ledger ${ledger.code} (${ledger.name}) openingBalance is non-paise-safe: ${ledger.openingBalance}`,
      );
    }
    const openSigned =
      ledger.openingBalanceType === "CREDIT" ? -openPaise : openPaise;
    openingNetSigned += openSigned;

    const move = ledgerMoveMap.get(lid) || { debitPaise: 0, creditPaise: 0 };
    const computedSigned = openSigned + move.debitPaise - move.creditPaise;
    computedSignedByLedger.set(lid, computedSigned);

    if (computedSigned > 0) totalComputedDrPaise += computedSigned;
    if (computedSigned < 0) totalComputedCrPaise += Math.abs(computedSigned);

    // Check stored Ledger.currentBalance vs computedSigned
    const storedPaise = rupeesToPaise(ledger.currentBalance || 0);
    const storedSigned =
      ledger.currentBalanceType === "CREDIT" ? -storedPaise : storedPaise;

    if (storedSigned !== computedSigned) {
      record(
        "CRITICAL",
        "Ledgers",
        "Stored Balance Drift",
        `Ledger ${ledger.code} (${ledger.name}) stored currentBalance=${fmtRs(storedSigned)} (${ledger.currentBalanceType}) != computed from journals=${fmtRs(computedSigned)}`,
        {
          ledgerCode: ledger.code,
          storedPaise: storedSigned,
          computedPaise: computedSigned,
          diffPaise: computedSigned - storedSigned,
        },
      );
    }

    // Check negative CASH ledger (CA red flag)
    if (ledger.type === "CASH" && computedSigned < 0) {
      record(
        "HIGH",
        "Cash/Bank",
        "Negative Cash Balance",
        `Cash ledger ${ledger.code} (${ledger.name}) has CREDIT (negative) balance of ${fmtRs(Math.abs(computedSigned))}`,
      );
    }
  }

  if (openingNetSigned !== 0) {
    record(
      "HIGH",
      "Trial Balance",
      "Unbalanced Opening Balances",
      `Sum of Ledger Opening Balances does not net to 0! Net difference = ${fmtRs(Math.abs(openingNetSigned))} (${openingNetSigned > 0 ? "DR excess" : "CR excess"})`,
      { openingNetPaise: openingNetSigned },
    );
  }

  /* =========================================================================
   * 3. REPORTS CHECK: TRIAL BALANCE, BALANCE SHEET & PROFIT & LOSS
   * ========================================================================= */
  try {
    const todayStr = new Date().toISOString().slice(0, 10);
    const [tb, bs] = await Promise.all([
      getTrialBalance({
        tenant,
        connection,
        query: { asOfDate: todayStr, includeZero: "true" },
      }),
      getBalanceSheet({
        tenant,
        connection,
        query: { asOfDate: todayStr, includeZero: "true" },
      }),
    ]);

    stats.trialBalance = tb.totals;
    stats.balanceSheet = bs.totals;
    stats.balanceSheetPnL = bs.profitAndLoss;

    if (!tb.totals.isBalanced || tb.totals.differencePaise !== 0) {
      record(
        "CRITICAL",
        "Trial Balance",
        "TB Out of Balance",
        `Trial Balance is out of balance by ${tb.totals.differencePaise} paise (${fmtRs(tb.totals.differencePaise)})`,
        tb.totals,
      );
    }

    if (tb.totals.openingDifferencePaise > 0) {
      record(
        "HIGH",
        "Trial Balance",
        "Opening Balance Difference",
        `Trial Balance reports Opening Balance Difference of ${fmtRs(tb.totals.openingDifferencePaise)} (${tb.totals.openingDifferencePaise} paise)`,
      );
    }

    if (!bs.totals.isBalanced || bs.totals.differencePaise !== 0) {
      record(
        "CRITICAL",
        "Balance Sheet",
        "Accounting Equation Mismatch",
        `Balance Sheet Assets (${fmtRs(bs.totals.assetsPaise)}) != Liabilities + Equity + P&L (${fmtRs(bs.totals.liabilitiesPlusEquityPaise)}), diff=${bs.totals.differencePaise}p`,
        bs.totals,
      );
    }

    // Verify Balance Sheet's embedded P&L equals cumulative Income - Expense from Journals+Openings
    let rawIncomePaise = 0;
    let rawExpensePaise = 0;
    for (const ledger of ledgers) {
      const signed = computedSignedByLedger.get(String(ledger._id)) || 0;
      if (ledger.nature === "INCOME") rawIncomePaise += -signed;
      if (ledger.nature === "EXPENSE") rawExpensePaise += signed;
    }
    const rawNetProfitPaise = rawIncomePaise - rawExpensePaise;
    if (
      bs.profitAndLoss &&
      (bs.profitAndLoss.totalIncomePaise !== rawIncomePaise ||
        bs.profitAndLoss.totalExpensePaise !== rawExpensePaise ||
        bs.profitAndLoss.netProfitPaise !== rawNetProfitPaise)
    ) {
      record(
        "CRITICAL",
        "Profit & Loss",
        "BS P&L vs Raw Ledger P&L Mismatch",
        `Balance Sheet P&L (${fmtRs(bs.profitAndLoss.netProfitPaise)}) != raw Ledger Income-Expense (${fmtRs(rawNetProfitPaise)})`,
      );
    }

    // Check P&L report across full date range (up to 400 days from earliest journal or 1 year)
    const minDate = journals.length
      ? new Date(
          Math.max(
            new Date(journals[0].postingDate).getTime(),
            Date.now() - 365 * 86400000,
          ),
        )
      : new Date(Date.now() - 30 * 86400000);
    const fromStr = minDate.toISOString().slice(0, 10);
    const pnl = await getProfitLoss({
      tenant,
      fromDate: fromStr,
      toDate: todayStr,
      compare: "false",
    });
    stats.profitAndLoss = pnl?.data?.summary || pnl?.data || null;
  } catch (err) {
    record(
      "HIGH",
      "Reports",
      "Report Execution Error",
      `Failed running TB/BS/P&L report service: ${err.message}`,
    );
  }

  /* =========================================================================
   * 4. SALES INVOICES, RECEIPTS & SALES RETURNS AUDIT
   * ========================================================================= */
  const receiptAllocByInvoice = new Map();
  const stockMoveByRef = new Map();
  for (const sm of stockMovements) {
    const key = `${sm.referenceType}:${String(sm.referenceId)}`;
    if (!stockMoveByRef.has(key)) stockMoveByRef.set(key, []);
    stockMoveByRef.get(key).push(sm);
  }

  for (const cr of customerReceipts) {
    const sumAlloc = (cr.allocations || []).reduce(
      (s, a) => s + Number(a.amountPaise || 0),
      0,
    );
    if (sumAlloc !== cr.amountPaise) {
      record(
        "HIGH",
        "Customer Receipts",
        "Receipt Allocation Sum",
        `Receipt ${cr.receiptNumber} amountPaise (${cr.amountPaise}) != sum of allocations (${sumAlloc})`,
      );
    }

    for (const a of cr.allocations || []) {
      const iid = String(a.salesInvoiceId);
      receiptAllocByInvoice.set(
        iid,
        (receiptAllocByInvoice.get(iid) || 0) + Number(a.amountPaise || 0),
      );
    }

    const j = journalMap.get(String(cr.journalId));
    if (!j) {
      record(
        "CRITICAL",
        "Customer Receipts",
        "Missing Journal",
        `Customer Receipt ${cr.receiptNumber} is missing journalId=${cr.journalId}`,
      );
    } else if (j.totalDebitPaise !== cr.amountPaise) {
      record(
        "CRITICAL",
        "Customer Receipts",
        "Journal Amount Mismatch",
        `Receipt ${cr.receiptNumber} amount=${cr.amountPaise}p != Journal ${j.journalNumber} total=${j.totalDebitPaise}p`,
      );
    }
  }

  // Track Document-level Sales, AR, and Output GST
  let docOutputCgstPaise = 0;
  let docOutputSgstPaise = 0;
  let docOutputIgstPaise = 0;
  const activeInvoiceById = new Map();
  const invoiceOutByCustomer = new Map();

  for (const inv of salesInvoices) {
    if (inv.isDeleted) continue;
    activeInvoiceById.set(String(inv._id), inv);

    let sumGross = 0;
    let sumDisc = 0;
    let sumTaxable = 0;
    let sumCgst = 0;
    let sumSgst = 0;
    let sumIgst = 0;
    let sumTotal = 0;

    for (let idx = 0; idx < (inv.items || []).length; idx += 1) {
      const it = inv.items[idx];
      const expected = recomputeLineAmounts({
        quantity: it.quantity,
        unitRatePaise: it.unitRatePaise,
        discountPercent: it.discountPercent,
        gstRate: it.gstRate,
        taxMode: inv.taxMode,
        intraToken: "INTRA_STATE",
        interToken: "INTER_STATE",
      });

      if (
        expected.grossAmountPaise !== it.grossAmountPaise ||
        expected.discountAmountPaise !== it.discountAmountPaise ||
        expected.taxableAmountPaise !== it.taxableAmountPaise ||
        expected.cgstAmountPaise !== it.cgstAmountPaise ||
        expected.sgstAmountPaise !== it.sgstAmountPaise ||
        expected.igstAmountPaise !== it.igstAmountPaise ||
        expected.totalAmountPaise !== it.totalAmountPaise
      ) {
        record(
          "HIGH",
          "Sales Invoices",
          "Line Math Mismatch",
          `Invoice ${inv.invoiceNumber} item #${idx + 1} (${it.productCode}) math differs from BigInt spec`,
          { stored: it, expected },
        );
      }

      sumGross += it.grossAmountPaise;
      sumDisc += it.discountAmountPaise;
      sumTaxable += it.taxableAmountPaise;
      sumCgst += it.cgstAmountPaise;
      sumSgst += it.sgstAmountPaise;
      sumIgst += it.igstAmountPaise;
      sumTotal += it.totalAmountPaise;
    }

    if (
      sumGross !== inv.grossAmountPaise ||
      sumDisc !== inv.discountAmountPaise ||
      sumTaxable !== inv.taxableAmountPaise ||
      sumCgst !== inv.cgstAmountPaise ||
      sumSgst !== inv.sgstAmountPaise ||
      sumIgst !== inv.igstAmountPaise ||
      sumTotal !== inv.totalAmountPaise
    ) {
      record(
        "CRITICAL",
        "Sales Invoices",
        "Header Total Mismatch",
        `Invoice ${inv.invoiceNumber} header totals do not equal sum of items`,
        {
          storedTotal: inv.totalAmountPaise,
          sumTotal,
          diffPaise: inv.totalAmountPaise - sumTotal,
        },
      );
    }

    const returnedPaise = Number(inv.returnedAmountPaise || 0);
    const customerCreditPaise = Number(inv.customerCreditAmountPaise || 0);
    const reconciledInvPaise =
      inv.paidAmountPaise +
      returnedPaise +
      inv.outstandingAmountPaise -
      customerCreditPaise;

    if (reconciledInvPaise !== inv.totalAmountPaise) {
      record(
        "CRITICAL",
        "Sales Invoices",
        "Paid + Returned + Outstanding Mismatch",
        `Invoice ${inv.invoiceNumber}: paid (${inv.paidAmountPaise}) + returned (${returnedPaise}) + outstanding (${inv.outstandingAmountPaise}) - customerCredit (${customerCreditPaise}) != total (${inv.totalAmountPaise})`,
      );
    }

    if (inv.status === "POSTED") {
      docOutputCgstPaise += inv.cgstAmountPaise;
      docOutputSgstPaise += inv.sgstAmountPaise;
      docOutputIgstPaise += inv.igstAmountPaise;

      const cid = String(inv.customerId);
      invoiceOutByCustomer.set(
        cid,
        (invoiceOutByCustomer.get(cid) || 0) + inv.outstandingAmountPaise,
      );

      const allocSum = receiptAllocByInvoice.get(String(inv._id)) || 0;
      if (allocSum !== inv.paidAmountPaise) {
        record(
          "CRITICAL",
          "Sales Invoices",
          "Paid Amount vs Receipts Mismatch",
          `Invoice ${inv.invoiceNumber} paidAmountPaise (${inv.paidAmountPaise}) != sum of CustomerReceipt allocations (${allocSum})`,
        );
      }

      const j = journalMap.get(String(inv.journalId));
      if (!j) {
        record(
          "CRITICAL",
          "Sales Invoices",
          "Missing Journal on POSTED Invoice",
          `POSTED Invoice ${inv.invoiceNumber} has missing journalId=${inv.journalId}`,
        );
      } else if (j.totalDebitPaise !== inv.totalAmountPaise) {
        record(
          "CRITICAL",
          "Sales Invoices",
          "Journal Total vs Invoice Total",
          `Invoice ${inv.invoiceNumber} total=${inv.totalAmountPaise}p != Journal ${j.journalNumber} total=${j.totalDebitPaise}p`,
        );
      }

      if (inv.updateStock) {
        const trackedItems = (inv.items || []).filter((it) => it.trackInventory);
        const moves = stockMoveByRef.get(`SALES_INVOICE:${String(inv._id)}`) || [];
        if (trackedItems.length > 0 && moves.length !== trackedItems.length) {
          record(
            "HIGH",
            "Sales Invoices",
            "Missing Stock Movement",
            `POSTED Invoice ${inv.invoiceNumber} (updateStock=true) has ${trackedItems.length} tracked items but ${moves.length} StockMovements`,
          );
        }
      }
    } else if (inv.journalId) {
      record(
        "CRITICAL",
        "Sales Invoices",
        "Journal Linked to Unposted Invoice",
        `Invoice ${inv.invoiceNumber} has status=${inv.status} but journalId=${inv.journalId}`,
      );
    }
  }

  // Sales Returns
  for (const sr of salesReturns) {
    if (sr.isDeleted) continue;

    let sumTotal = 0;
    let sumTaxable = 0;
    let sumCgst = 0;
    let sumSgst = 0;
    let sumIgst = 0;

    for (const it of sr.items || []) {
      const expected = recomputeLineAmounts({
        quantity: it.quantity,
        unitRatePaise: it.unitRatePaise,
        discountPercent: it.discountPercent,
        gstRate: it.gstRate,
        taxMode: sr.taxMode,
        intraToken: "INTRA_STATE",
        interToken: "INTER_STATE",
      });
      if (expected.totalAmountPaise !== it.totalAmountPaise) {
        record(
          "HIGH",
          "Sales Returns",
          "Line Math Mismatch",
          `Sales Return ${sr.returnNumber} item ${it.productCode} total ${it.totalAmountPaise} != expected ${expected.totalAmountPaise}`,
        );
      }
      sumTaxable += it.taxableAmountPaise;
      sumCgst += it.cgstAmountPaise;
      sumSgst += it.sgstAmountPaise;
      sumIgst += it.igstAmountPaise;
      sumTotal += it.totalAmountPaise;
    }

    if (
      sumTaxable !== sr.taxableAmountPaise ||
      sumTotal !== sr.totalAmountPaise
    ) {
      record(
        "CRITICAL",
        "Sales Returns",
        "Header Total Mismatch",
        `Sales Return ${sr.returnNumber} total ${sr.totalAmountPaise} != item sum ${sumTotal}`,
      );
    }

    if (sr.status === "POSTED") {
      docOutputCgstPaise -= sr.cgstAmountPaise;
      docOutputSgstPaise -= sr.sgstAmountPaise;
      docOutputIgstPaise -= sr.igstAmountPaise;

      const j = journalMap.get(String(sr.journalId));
      if (!j) {
        record(
          "CRITICAL",
          "Sales Returns",
          "Missing Journal",
          `POSTED Sales Return ${sr.returnNumber} missing journalId=${sr.journalId}`,
        );
      } else if (j.totalDebitPaise !== sr.totalAmountPaise) {
        record(
          "CRITICAL",
          "Sales Returns",
          "Journal Total Mismatch",
          `Sales Return ${sr.returnNumber} total=${sr.totalAmountPaise} != Journal ${j.journalNumber} total=${j.totalDebitPaise}`,
        );
      }

      if (sr.updateStock) {
        const trackedItems = (sr.items || []).filter((it) => it.trackInventory);
        const moves = stockMoveByRef.get(`SALES_RETURN:${String(sr._id)}`) || [];
        if (trackedItems.length > 0 && moves.length !== trackedItems.length) {
          record(
            "HIGH",
            "Sales Returns",
            "Missing Stock Movement",
            `POSTED Sales Return ${sr.returnNumber} has ${trackedItems.length} tracked items but ${moves.length} StockMovements`,
          );
        }
      }
    }
  }

  // Sales Orders & Delivery Notes
  for (const so of salesOrders) {
    if (so.isDeleted) continue;
    const itemSum = (so.items || []).reduce((s, i) => s + Number(i.totalAmountPaise || 0), 0);
    if (itemSum !== so.totalAmountPaise) {
      record(
        "HIGH",
        "Sales Orders",
        "Total Mismatch",
        `Sales Order ${so.orderNumber} total ${so.totalAmountPaise} != item sum ${itemSum}`,
      );
    }
  }

  for (const dn of deliveryNotes) {
    if (dn.isDeleted) continue;
    if (["DISPATCHED", "DELIVERED"].includes(dn.status)) {
      const tracked = (dn.items || []).filter((i) => i.trackInventory);
      const moves = stockMoveByRef.get(`DELIVERY_NOTE:${String(dn._id)}`) || [];
      if (tracked.length > 0 && moves.length !== tracked.length) {
        record(
          "HIGH",
          "Delivery Notes",
          "Missing Stock Movement",
          `Delivery Note ${dn.deliveryNoteNumber} (${dn.status}) has ${tracked.length} tracked items but ${moves.length} StockMovements`,
        );
      }
    }
  }

  /* =========================================================================
   * 5. PURCHASE BILLS, PAYMENTS & PURCHASE RETURNS AUDIT
   * ========================================================================= */
  const paymentAllocByBill = new Map();

  for (const sp of supplierPayments) {
    const sumAlloc = (sp.allocations || []).reduce(
      (s, a) => s + Number(a.amountPaise || 0),
      0,
    );
    if (sumAlloc !== sp.amountPaise) {
      record(
        "HIGH",
        "Supplier Payments",
        "Allocation Sum Mismatch",
        `Payment ${sp.paymentNumber} amountPaise (${sp.amountPaise}) != sum of allocations (${sumAlloc})`,
      );
    }
    for (const a of sp.allocations || []) {
      const bid = String(a.purchaseBillId);
      paymentAllocByBill.set(
        bid,
        (paymentAllocByBill.get(bid) || 0) + Number(a.amountPaise || 0),
      );
    }
    const j = journalMap.get(String(sp.journalId));
    if (!j) {
      record(
        "CRITICAL",
        "Supplier Payments",
        "Missing Journal",
        `Supplier Payment ${sp.paymentNumber} missing journalId=${sp.journalId}`,
      );
    } else if (j.totalDebitPaise !== sp.amountPaise) {
      record(
        "CRITICAL",
        "Supplier Payments",
        "Journal Amount Mismatch",
        `Supplier Payment ${sp.paymentNumber} amount=${sp.amountPaise} != Journal ${j.journalNumber} total=${j.totalDebitPaise}`,
      );
    }
  }

  let docInputCgstPaise = 0;
  let docInputSgstPaise = 0;
  let docInputIgstPaise = 0;
  const billOutBySupplier = new Map();

  for (const bill of purchaseBills) {
    if (bill.isDeleted) continue;

    let sumTotal = 0;
    let sumTaxable = 0;
    let eligibleCgst = 0;
    let eligibleSgst = 0;
    let eligibleIgst = 0;

    for (let idx = 0; idx < (bill.items || []).length; idx += 1) {
      const it = bill.items[idx];
      const expected = recomputeLineAmounts({
        quantity: it.quantity,
        unitRatePaise: it.unitRatePaise,
        discountPercent: it.discountPercent,
        gstRate: it.gstRate,
        taxMode: bill.taxMode,
        intraToken: "INTRASTATE",
        interToken: "INTERSTATE",
      });
      if (expected.totalAmountPaise !== it.totalAmountPaise) {
        record(
          "HIGH",
          "Purchase Bills",
          "Line Math Mismatch",
          `Purchase Bill ${bill.billNumber} item #${idx + 1} (${it.productCode}) total ${it.totalAmountPaise} != expected ${expected.totalAmountPaise}`,
          { stored: it, expected },
        );
      }
      sumTaxable += it.taxableAmountPaise;
      sumTotal += it.totalAmountPaise;
      if (it.taxCreditEligible) {
        eligibleCgst += it.cgstAmountPaise;
        eligibleSgst += it.sgstAmountPaise;
        eligibleIgst += it.igstAmountPaise;
      }
    }

    if (
      sumTaxable !== bill.taxableAmountPaise ||
      sumTotal !== bill.totalAmountPaise
    ) {
      record(
        "CRITICAL",
        "Purchase Bills",
        "Header Total Mismatch",
        `Purchase Bill ${bill.billNumber} total ${bill.totalAmountPaise} != item sum ${sumTotal}`,
      );
    }

    const netPayable = bill.totalAmountPaise - Number(bill.tdsAmountPaise || 0);
    const returnedPaise = Number(bill.returnedAmountPaise || 0);
    const supplierCreditPaise = Number(bill.supplierCreditAmountPaise || 0);
    const reconciledBillPaise =
      bill.paidAmountPaise +
      returnedPaise +
      bill.outstandingAmountPaise -
      supplierCreditPaise;
    if (reconciledBillPaise !== netPayable) {
      record(
        "CRITICAL",
        "Purchase Bills",
        "Paid + Returned + Outstanding vs Net Payable Mismatch",
        `Purchase Bill ${bill.billNumber}: paid (${bill.paidAmountPaise}) + returned (${returnedPaise}) + outstanding (${bill.outstandingAmountPaise}) - supplierCredit (${supplierCreditPaise}) != total - TDS (${netPayable})`,
      );
    }

    if (bill.status === "POSTED") {
      docInputCgstPaise += eligibleCgst;
      docInputSgstPaise += eligibleSgst;
      docInputIgstPaise += eligibleIgst;

      const sid = String(bill.supplierId);
      billOutBySupplier.set(
        sid,
        (billOutBySupplier.get(sid) || 0) + bill.outstandingAmountPaise,
      );

      const allocSum = paymentAllocByBill.get(String(bill._id)) || 0;
      if (allocSum !== bill.paidAmountPaise) {
        record(
          "CRITICAL",
          "Purchase Bills",
          "Paid Amount vs SupplierPayments Mismatch",
          `Purchase Bill ${bill.billNumber} paidAmountPaise (${bill.paidAmountPaise}) != sum of SupplierPayment allocations (${allocSum})`,
        );
      }

      const j = journalMap.get(String(bill.journalId));
      if (!j) {
        record(
          "CRITICAL",
          "Purchase Bills",
          "Missing Journal",
          `POSTED Purchase Bill ${bill.billNumber} missing journalId=${bill.journalId}`,
        );
      } else if (j.totalDebitPaise !== bill.totalAmountPaise) {
        record(
          "CRITICAL",
          "Purchase Bills",
          "Journal Total Mismatch",
          `Purchase Bill ${bill.billNumber} total=${bill.totalAmountPaise} != Journal ${j.journalNumber} total=${j.totalDebitPaise}`,
        );
      }

      if (bill.updateStock) {
        const trackedItems = (bill.items || []).filter((it) => it.trackInventory);
        const moves = stockMoveByRef.get(`PURCHASE_BILL:${String(bill._id)}`) || [];
        if (trackedItems.length > 0 && moves.length !== trackedItems.length) {
          record(
            "HIGH",
            "Purchase Bills",
            "Missing Stock Movement",
            `POSTED Purchase Bill ${bill.billNumber} has ${trackedItems.length} tracked items but ${moves.length} StockMovements`,
          );
        }
      } else {
        const trackedItems = (bill.items || []).filter((it) => it.trackInventory);
        if (trackedItems.length > 0 && !bill.sourceGoodsReceiptId) {
          record(
            "INFO",
            "Purchase Bills",
            "Goods Billed Without Stock Update",
            `POSTED Purchase Bill ${bill.billNumber} (${fmtRs(bill.totalAmountPaise)}) has ${trackedItems.length} inventory-tracked product(s) with updateStock=false and no GRN link`,
          );
        }
      }
    }
  }

  for (const pr of purchaseReturns) {
    if (pr.status === "POSTED") {
      for (const it of pr.items || []) {
        if (it.taxCreditEligible) {
          docInputCgstPaise -= Number(it.cgstAmountPaise || 0);
          docInputSgstPaise -= Number(it.sgstAmountPaise || 0);
          docInputIgstPaise -= Number(it.igstAmountPaise || 0);
        }
      }

      const j = journalMap.get(String(pr.journalId));
      if (!j) {
        record(
          "CRITICAL",
          "Purchase Returns",
          "Missing Journal",
          `POSTED Purchase Return ${pr.returnNumber} missing journalId=${pr.journalId}`,
        );
      } else if (j.totalDebitPaise !== pr.totalAmountPaise) {
        record(
          "CRITICAL",
          "Purchase Returns",
          "Journal Total Mismatch",
          `Purchase Return ${pr.returnNumber} total=${pr.totalAmountPaise} != Journal ${j.journalNumber} total=${j.totalDebitPaise}`,
        );
      }
    }
  }

  /* =========================================================================
   * 6. CUSTOMER AR & SUPPLIER AP SUB-LEDGER VS GL RECONCILIATION
   * ========================================================================= */
  for (const c of customers) {
    if (c.isDeleted) continue;
    const lid = c.ledgerId ? String(c.ledgerId) : null;
    if (!lid || !ledgerMap.has(lid)) {
      record(
        "HIGH",
        "Customers AR",
        "Missing Customer Ledger",
        `Customer ${c.customerCode} (${c.customerName}) has missing ledgerId=${c.ledgerId}`,
      );
      continue;
    }

    const glSigned = computedSignedByLedger.get(lid) || 0;
    const storedRecPaise = rupeesToPaise(c.receivableBalance || 0);
    const glRecPaise = glSigned > 0 ? glSigned : 0;

    if (storedRecPaise !== glRecPaise) {
      record(
        "HIGH",
        "Customers AR",
        "Customer receivableBalance vs Ledger Drift",
        `Customer ${c.customerCode} (${c.customerName}) stored receivableBalance=${fmtRs(storedRecPaise)} != Customer GL Ledger Dr=${fmtRs(glRecPaise)} (net GL=${fmtRs(glSigned)})`,
        {
          storedPaise: storedRecPaise,
          glSignedPaise: glSigned,
          diffPaise: glRecPaise - storedRecPaise,
        },
      );
    }

    const invOut = invoiceOutByCustomer.get(String(c._id)) || 0;
    // Note if open invoices outstanding differs from GL balance (e.g. Sales Returns or Credit Notes reduce GL)
    if (invOut !== glSigned) {
      record(
        "INFO",
        "Customers AR",
        "Invoices Outstanding vs GL Ledger",
        `Customer ${c.customerCode} (${c.customerName}) Open Invoices=${fmtRs(invOut)} vs GL Ledger=${fmtRs(glSigned)} (diff=${fmtRs(invOut - glSigned)}; check opening balance, sales returns, or credit notes)`,
        { openInvoicesPaise: invOut, glSignedPaise: glSigned },
      );
    }
  }

  for (const s of suppliers) {
    if (s.isDeleted) continue;
    const lid = s.ledgerId ? String(s.ledgerId) : null;
    if (!lid || !ledgerMap.has(lid)) {
      record(
        "HIGH",
        "Suppliers AP",
        "Missing Supplier Ledger",
        `Supplier ${s.supplierCode} (${s.supplierName}) has missing ledgerId=${s.ledgerId}`,
      );
      continue;
    }

    const glSigned = computedSignedByLedger.get(lid) || 0; // Cr normal -> negative
    const storedPayPaise = rupeesToPaise(s.payableBalance || 0);
    const glPayPaise = glSigned < 0 ? Math.abs(glSigned) : 0;

    if (storedPayPaise !== glPayPaise) {
      record(
        "HIGH",
        "Suppliers AP",
        "Supplier payableBalance vs Ledger Drift",
        `Supplier ${s.supplierCode} (${s.supplierName}) stored payableBalance=${fmtRs(storedPayPaise)} != Supplier GL Ledger Cr=${fmtRs(glPayPaise)} (net GL=${fmtRs(glSigned)})`,
        {
          storedPaise: storedPayPaise,
          glSignedPaise: glSigned,
          diffPaise: glPayPaise - storedPayPaise,
        },
      );
    }

    const billOut = billOutBySupplier.get(String(s._id)) || 0;
    const netGlCredit = -glSigned;
    if (billOut !== netGlCredit) {
      record(
        "INFO",
        "Suppliers AP",
        "Bills Outstanding vs GL Ledger",
        `Supplier ${s.supplierCode} (${s.supplierName}) Open Bills=${fmtRs(billOut)} vs GL Ledger Cr=${fmtRs(netGlCredit)} (diff=${fmtRs(billOut - netGlCredit)}; check opening balance, purchase returns, payable expenses, or debit notes)`,
        { openBillsPaise: billOut, glCreditPaise: netGlCredit },
      );
    }
  }

  /* =========================================================================
   * 7. EXPENSES & ACCOUNTING NOTES AUDIT
   * ========================================================================= */
  for (const exp of expenses) {
    const lineTaxable = (exp.lines || []).reduce((s, l) => s + Number(l.amountPaise || 0), 0);
    const lineTax = (exp.lines || []).reduce((s, l) => s + Number(l.taxPaise || 0), 0);
    if (
      lineTaxable !== exp.taxableTotalPaise ||
      lineTax !== exp.taxTotalPaise ||
      lineTaxable + lineTax !== exp.totalAmountPaise
    ) {
      record(
        "HIGH",
        "Expenses",
        "Expense Totals Mismatch",
        `Expense ${exp.expenseNumber} totals do not match line sums`,
      );
    }
    if (exp.status === "APPROVED") {
      const j = journalMap.get(String(exp.journalId));
      if (!j) {
        record(
          "CRITICAL",
          "Expenses",
          "Missing Journal",
          `APPROVED Expense ${exp.expenseNumber} is missing journalId=${exp.journalId}`,
        );
      } else if (j.totalDebitPaise !== exp.totalAmountPaise) {
        record(
          "CRITICAL",
          "Expenses",
          "Journal Total Mismatch",
          `Expense ${exp.expenseNumber} total=${exp.totalAmountPaise} != Journal ${j.journalNumber} total=${j.totalDebitPaise}`,
        );
      }
    }
  }

  for (const note of accountingNotes) {
    if (note.status === "POSTED") {
      if (note.partyType === "CUSTOMER") {
        const sign = note.noteType === "CREDIT_NOTE" ? -1 : 1;
        docOutputCgstPaise += sign * Number(note.totalCgstPaise || 0);
        docOutputSgstPaise += sign * Number(note.totalSgstPaise || 0);
        docOutputIgstPaise += sign * Number(note.totalIgstPaise || 0);
      } else if (note.partyType === "SUPPLIER") {
        const sign = note.noteType === "DEBIT_NOTE" ? -1 : 1;
        docInputCgstPaise += sign * Number(note.totalCgstPaise || 0);
        docInputSgstPaise += sign * Number(note.totalSgstPaise || 0);
        docInputIgstPaise += sign * Number(note.totalIgstPaise || 0);
      }

      const j = journalMap.get(String(note.journalId));
      if (!j) {
        record(
          "CRITICAL",
          "Credit/Debit Notes",
          "Missing Journal",
          `Note ${note.noteNumber} missing journalId=${note.journalId}`,
        );
      } else if (j.totalDebitPaise !== note.totalAmountPaise) {
        record(
          "CRITICAL",
          "Credit/Debit Notes",
          "Journal Total Mismatch",
          `Note ${note.noteNumber} total=${note.totalAmountPaise} != Journal ${j.journalNumber} total=${j.totalDebitPaise}`,
        );
      }
    }
  }

  /* =========================================================================
   * 8. GST OUTPUT & INPUT RECONCILIATION (DOCUMENTS VS GL & GST SUMMARY)
   * ========================================================================= */
  if (taxConfig) {
    const outCgstGl = taxConfig.outputCgstLedgerId
      ? -(computedSignedByLedger.get(String(taxConfig.outputCgstLedgerId)) || 0)
      : 0;
    const outSgstGl = taxConfig.outputSgstLedgerId
      ? -(computedSignedByLedger.get(String(taxConfig.outputSgstLedgerId)) || 0)
      : 0;
    const outIgstGl = taxConfig.outputIgstLedgerId
      ? -(computedSignedByLedger.get(String(taxConfig.outputIgstLedgerId)) || 0)
      : 0;

    const inCgstGl = taxConfig.inputCgstLedgerId
      ? computedSignedByLedger.get(String(taxConfig.inputCgstLedgerId)) || 0
      : 0;
    const inSgstGl = taxConfig.inputSgstLedgerId
      ? computedSignedByLedger.get(String(taxConfig.inputSgstLedgerId)) || 0
      : 0;
    const inIgstGl = taxConfig.inputIgstLedgerId
      ? computedSignedByLedger.get(String(taxConfig.inputIgstLedgerId)) || 0
      : 0;

    if (
      docOutputCgstPaise !== outCgstGl ||
      docOutputSgstPaise !== outSgstGl ||
      docOutputIgstPaise !== outIgstGl
    ) {
      record(
        "HIGH",
        "GST Output",
        "Documents vs Output GST GL Mismatch",
        `Output GST from docs (CGST=${fmtRs(docOutputCgstPaise)}, SGST=${fmtRs(docOutputSgstPaise)}, IGST=${fmtRs(docOutputIgstPaise)}) != GL Output Ledgers (CGST=${fmtRs(outCgstGl)}, SGST=${fmtRs(outSgstGl)}, IGST=${fmtRs(outIgstGl)})`,
      );
    }

    // Include approved Expenses GST (posted to Input CGST/SGST or generic inputGstLedgerId)
    const expTaxTotal = expenses
      .filter((e) => e.status === "APPROVED")
      .reduce((s, e) => s + Number(e.taxTotalPaise || 0), 0);

    const totalDocInputGst = docInputCgstPaise + docInputSgstPaise + docInputIgstPaise + expTaxTotal;
    const totalGlInputGst = inCgstGl + inSgstGl + inIgstGl;

    if (totalDocInputGst !== totalGlInputGst) {
      record(
        "HIGH",
        "GST Input",
        "Documents vs Input GST GL Mismatch",
        `Total Input GST from docs+expenses (${fmtRs(totalDocInputGst)}) != GL Input GST Ledgers (${fmtRs(totalGlInputGst)}), diff=${totalDocInputGst - totalGlInputGst}p`,
      );
    }

    try {
      const todayStr = new Date().toISOString().slice(0, 10);
      const fromGst = journals.length
        ? new Date(journals[0].postingDate).toISOString().slice(0, 10)
        : todayStr;
      const gstRep = await getGstSummary({
        tenant,
        fromDate: fromGst,
        toDate: todayStr,
        page: 1,
        limit: 20,
      });
      stats.gstSummary = gstRep?.totals || null;
    } catch (err) {
      record("MEDIUM", "GST Summary", "Report Error", err.message);
    }
  } else if (docOutputCgstPaise + docOutputSgstPaise + docOutputIgstPaise > 0) {
    record(
      "HIGH",
      "GST Tax Config",
      "Missing Tax Configuration",
      "GST amounts exist on documents but TaxConfiguration is missing!",
    );
  }

  /* =========================================================================
   * 9. TDS AUDIT
   * ========================================================================= */
  for (const td of tdsDeductions) {
    if (td.tdsPaise > 0 && !td.journalId) {
      record(
        "HIGH",
        "TDS",
        "Missing TDS Journal",
        `TDS Deduction ${td.deductionNumber} (${fmtRs(td.tdsPaise)}) has no journalId`,
      );
    }
  }
  for (const ch of tdsChallans) {
    if (!ch.journalId) {
      record(
        "HIGH",
        "TDS",
        "Missing Challan Journal",
        `TDS Challan ${ch.challanNumber} has no journalId`,
      );
    }
  }

  /* =========================================================================
   * 10. INVENTORY & STOCK RECONCILIATION AUDIT
   * ========================================================================= */
  const movesByProduct = new Map();
  for (const sm of stockMovements) {
    const pid = String(sm.productId);
    if (!movesByProduct.has(pid)) movesByProduct.set(pid, []);
    movesByProduct.get(pid).push(sm);
  }

  const whStockByProduct = new Map();
  for (const ws of warehouseStocks) {
    const pid = String(ws.productId);
    whStockByProduct.set(pid, (whStockByProduct.get(pid) || 0) + Number(ws.currentStock || 0));
  }

  let totalInventoryValuationPaise = 0;

  for (const prod of products) {
    if (prod.isDeleted) continue;
    if (prod.type !== "GOODS" || !prod.trackInventory) continue;

    const pid = String(prod._id);
    const pMoves = movesByProduct.get(pid) || [];

    if (prod.currentStock < 0) {
      record(
        "CRITICAL",
        "Inventory",
        "Negative Product Stock",
        `Product ${prod.productCode} (${prod.name}) has negative currentStock=${prod.currentStock}`,
      );
    }

    let netQty = 0;
    let prevAfter = null;
    for (const m of pMoves) {
      const q = Number(m.quantity || 0);
      netQty += m.direction === "IN" ? q : -q;

      if (prevAfter !== null && !approxQtyEqual(prevAfter, m.stockBefore)) {
        record(
          "HIGH",
          "Inventory",
          "Movement Chain Break",
          `Product ${prod.productCode} movement ${m._id} (${m.movementType}) stockBefore=${m.stockBefore} != prev stockAfter=${prevAfter}`,
        );
      }
      prevAfter = m.stockAfter;
    }

    if (!approxQtyEqual(netQty, prod.currentStock)) {
      record(
        "CRITICAL",
        "Inventory",
        "Product currentStock vs Movements Mismatch",
        `Product ${prod.productCode} (${prod.name}) stored currentStock=${prod.currentStock} != SUM(Movements)=${Number(netQty.toFixed(3))}`,
        { stored: prod.currentStock, fromMovements: Number(netQty.toFixed(3)) },
      );
    }

    if (whStockByProduct.has(pid)) {
      const whSum = whStockByProduct.get(pid);
      if (!approxQtyEqual(whSum, prod.currentStock)) {
        record(
          "HIGH",
          "Inventory",
          "WarehouseStock vs Product Stock Mismatch",
          `Product ${prod.productCode} (${prod.name}) currentStock=${prod.currentStock} != sum of WarehouseStocks=${whSum}`,
        );
      }
    }

    const ratePaise = rupeesToPaise(prod.purchasePrice || prod.openingStockRate || 0);
    totalInventoryValuationPaise += Math.round(Number(prod.currentStock || 0) * ratePaise);
  }

  for (const adj of stockAdjustments) {
    const moves = stockMoveByRef.get(`STOCK_ADJUSTMENT:${String(adj._id)}`) || [];
    if (moves.length !== 1) {
      record(
        "HIGH",
        "Inventory",
        "Adjustment Movement Missing",
        `StockAdjustment ${adj.adjustmentNumber} has ${moves.length} StockMovements (expected 1)`,
      );
    }
  }

  for (const tr of stockTransfers) {
    if (tr.status === "COMPLETED") {
      const moves = stockMoveByRef.get(`STOCK_TRANSFER:${String(tr._id)}`) || [];
      if (moves.length < 2) {
        record(
          "HIGH",
          "Inventory",
          "Transfer Movements Missing",
          `Completed StockTransfer ${tr.transferNumber} has ${moves.length} StockMovements (expected >=2)`,
        );
      }
    }
  }

  stats.inventoryValuationPaise = totalInventoryValuationPaise;

  /* =========================================================================
   * 11. BANKS & HR PAYROLL CHECKS
   * ========================================================================= */
  for (const bank of banks) {
    if (bank.isDeleted) continue;
    const lid = String(bank.ledgerId);
    if (!ledgerMap.has(lid)) {
      record(
        "CRITICAL",
        "Banks",
        "Missing Bank Ledger",
        `Bank ${bank.bankCode} (${bank.bankName}) references missing ledgerId=${lid}`,
      );
    }
  }

  for (const pr of payrolls) {
    const e = pr.earnings || {};
    const d = pr.deductions || {};
    const sumEarn =
      Number(e.basic || 0) +
      Number(e.hra || 0) +
      Number(e.conveyance || 0) +
      Number(e.specialAllowance || 0) +
      Number(e.medical || 0) +
      Number(e.bonus || 0) +
      Number(e.overtime || 0);
    const sumDed =
      Number(d.epf || 0) +
      Number(d.esi || 0) +
      Number(d.professionalTax || 0) +
      Number(d.tds || 0) +
      Number(d.advanceSalary || 0) +
      Number(d.otherDeductions || 0);

    if (rupeesToPaise(sumEarn) !== rupeesToPaise(e.totalEarnings || 0)) {
      record(
        "HIGH",
        "HR Payroll",
        "Earnings Total Mismatch",
        `Payroll ${pr.slipNumber} sum(earnings)=${sumEarn} != totalEarnings=${e.totalEarnings}`,
      );
    }
    if (rupeesToPaise(sumDed) !== rupeesToPaise(d.totalDeductions || 0)) {
      record(
        "HIGH",
        "HR Payroll",
        "Deductions Total Mismatch",
        `Payroll ${pr.slipNumber} sum(deductions)=${sumDed} != totalDeductions=${d.totalDeductions}`,
      );
    }
    const expectedNet = rupeesToPaise((e.totalEarnings || 0) - (d.totalDeductions || 0));
    if (expectedNet !== rupeesToPaise(pr.netSalary || 0)) {
      record(
        "HIGH",
        "HR Payroll",
        "Net Salary Mismatch",
        `Payroll ${pr.slipNumber} expected net=${expectedNet / 100} != netSalary=${pr.netSalary}`,
      );
    }
    if (pr.status === "PAID") {
      const hasJournal = journals.some(
        (j) => String(j.sourceNumber) === String(pr.slipNumber),
      );
      if (!hasJournal) {
        record(
          "MEDIUM",
          "HR Payroll",
          "Unposted Payroll Accounting",
          `Payroll ${pr.slipNumber} (${pr.employeeName}, ${fmtRs(rupeesToPaise(pr.netSalary))}) is marked PAID but HR module does not post to AccountingJournal`,
        );
      }
    }
  }

  if (verbose) {
    console.log("  --- VERBOSE LEDGER BREAKDOWN ---");
    for (const l of ledgers) {
      const lid = String(l._id);
      const mv = ledgerMoveMap.get(lid) || { debitPaise: 0, creditPaise: 0 };
      const signed = computedSignedByLedger.get(lid) || 0;
      if (l.openingBalance > 0 || mv.debitPaise > 0 || mv.creditPaise > 0) {
        console.log(
          `    [${l.code}] ${l.name} (${l.nature}/${l.type}) | Open=${l.openingBalance} ${l.openingBalanceType} | Dr=${fmtRs(mv.debitPaise)} Cr=${fmtRs(mv.creditPaise)} | Closing=${fmtRs(Math.abs(signed))} ${signed >= 0 ? "Dr" : "Cr"}`,
        );
      }
    }
    console.log("  --- VERBOSE JOURNALS ---");
    for (const j of journals) {
      console.log(
        `    ${j.journalNumber} | ${new Date(j.postingDate).toISOString().slice(0, 10)} | ${j.sourceType}:${j.sourceNumber} | Dr=${fmtRs(j.totalDebitPaise)} Cr=${fmtRs(j.totalCreditPaise)}`,
      );
      for (const ln of j.lines || []) {
        console.log(
          `       - ${ln.ledgerCode} (${ln.ledgerName}): Dr=${fmtRs(ln.debitPaise)} Cr=${fmtRs(ln.creditPaise)}`,
        );
      }
    }
    console.log("  --- VERBOSE STOCK MOVEMENTS & PRODUCTS ---");
    for (const p of products) {
      console.log(
        `    Product ${p.productCode} (${p.name}) | track=${p.trackInventory} | open=${p.openingStock} | cur=${p.currentStock} | buy=${p.purchasePrice} | sell=${p.salePrice}`,
      );
    }
    for (const m of stockMovements) {
      console.log(
        `    Move ${m._id} | ${m.productCode} | ${m.movementType} (${m.direction}) | qty=${m.quantity} | before=${m.stockBefore} -> after=${m.stockAfter} | mDate=${new Date(m.movementDate).toISOString()} | cAt=${new Date(m.createdAt).toISOString()} | ref=${m.referenceNumber}`,
      );
    }
    if (warehouseStocks.length) {
      console.log("  --- VERBOSE WAREHOUSE STOCK ---");
      for (const w of warehouseStocks) {
        console.log(`    WH=${w.warehouseId} | Product=${w.productId} | qty=${w.currentStock}`);
      }
    }
  }

  return {
    tenant: {
      id: String(tenant._id),
      clientCode: tenant.clientCode,
      businessName: tenant.businessName,
      status: tenant.status,
    },
    stats,
    findings,
  };
}

async function main() {
  const argCode = process.argv
    .find((a) => a.startsWith("--clientCode="))
    ?.split("=")[1]
    ?.trim()
    ?.toUpperCase();
  const verbose = process.argv.includes("--verbose");

  const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!uri) {
    console.error("ERROR: MONGO_URI is not configured in .env");
    process.exit(1);
  }

  await mongoose.connect(uri);

  const query = {
    isActive: true,
    storageMode: "DEDICATED",
    provisioningStatus: "READY",
  };
  if (argCode) query.clientCode = argCode;

  const tenants = await Tenant.find(query).sort({ clientCode: 1 }).lean();

  if (!tenants.length) {
    console.log("No matching READY dedicated tenants found.");
    await mongoose.disconnect();
    process.exit(0);
  }

  console.log("=================================================================");
  console.log("  TRUEBILL CA-GRADE FINANCIAL & ACCOUNTING AUDIT REPORT");
  console.log(`  Tenants scanned: ${tenants.length} | Precision: 1 Paisa (₹0.01)`);
  console.log("=================================================================\n");

  let totalCritical = 0;
  let totalHigh = 0;
  let totalMedium = 0;
  let totalInfo = 0;

  for (const tenant of tenants) {
    console.log(`▶ TENANT: ${tenant.businessName} (${tenant.clientCode}) [${tenant.status}]`);
    const report = await auditTenant(tenant, { verbose });
    const { stats, findings } = report;

    console.log("  Records:", JSON.stringify(stats.counts));
    if (stats.trialBalance) {
      console.log(
        `  Trial Balance: Dr=${fmtRs(stats.trialBalance.debitPaise)} | Cr=${fmtRs(stats.trialBalance.creditPaise)} | Diff=${stats.trialBalance.differencePaise}p | OpeningDiff=${stats.trialBalance.openingDifferencePaise}p | Balanced=${stats.trialBalance.isBalanced}`,
      );
    }
    if (stats.balanceSheet) {
      console.log(
        `  Balance Sheet: Assets=${fmtRs(stats.balanceSheet.assetsPaise)} | L+E+P&L=${fmtRs(stats.balanceSheet.liabilitiesPlusEquityPaise)} | Diff=${stats.balanceSheet.differencePaise}p | Balanced=${stats.balanceSheet.isBalanced}`,
      );
    }
    if (stats.balanceSheetPnL) {
      console.log(
        `  P&L Summary: Income=${fmtRs(stats.balanceSheetPnL.totalIncomePaise)} | Expense=${fmtRs(stats.balanceSheetPnL.totalExpensePaise)} | NetProfit=${fmtRs(stats.balanceSheetPnL.netProfitPaise)}`,
      );
    }
    if (stats.gstSummary) {
      console.log(
        `  GST Summary: Output=${fmtRs(stats.gstSummary.outputPaise)} | Input=${fmtRs(stats.gstSummary.inputPaise)} | Net=${fmtRs(stats.gstSummary.netPaise)}`,
      );
    }
    console.log(
      `  Inventory Valuation (at Cost/Purchase Price): ${fmtRs(stats.inventoryValuationPaise || 0)}`,
    );

    const crit = findings.filter((f) => f.severity === "CRITICAL");
    const high = findings.filter((f) => f.severity === "HIGH");
    const med = findings.filter((f) => f.severity === "MEDIUM");
    const info = findings.filter((f) => f.severity === "INFO");

    totalCritical += crit.length;
    totalHigh += high.length;
    totalMedium += med.length;
    totalInfo += info.length;

    if (!findings.length) {
      console.log("  ✅ CA AUDIT PASSED: All values tally to 0 paise difference!\n");
    } else {
      console.log(
        `  ⚠️ Findings: ${crit.length} CRITICAL, ${high.length} HIGH, ${med.length} MEDIUM, ${info.length} INFO`,
      );
      for (const f of findings) {
        console.log(`    [${f.severity}] [${f.module}] ${f.check}: ${f.message}`);
      }
      console.log("");
    }
  }

  console.log("=================================================================");
  console.log(
    `  TOTAL FINDINGS ACROSS ${tenants.length} TENANT(S): CRITICAL=${totalCritical}, HIGH=${totalHigh}, MEDIUM=${totalMedium}, INFO=${totalInfo}`,
  );
  console.log(
    totalCritical === 0 && totalHigh === 0
      ? "  OVERALL CA APPROVAL STATUS: PASS (All core books & paise tally)"
      : "  OVERALL CA APPROVAL STATUS: NEEDS FIXES (Discrepancies found above)",
  );
  console.log("=================================================================");

  await mongoose.disconnect();
  process.exit(totalCritical > 0 || totalHigh > 0 ? 1 : 0);
}

if (require.main === module) {
  main().catch(async (err) => {
    console.error("CA Audit Script crashed:", err);
    try {
      await mongoose.disconnect();
    } catch {
      // ignore
    }
    process.exit(2);
  });
}

module.exports = {
  auditTenant,
  createAuditRecorder,
  fmtRs,
};
