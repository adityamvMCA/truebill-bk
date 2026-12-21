"use strict";

const mongoose = require("mongoose");
const { getReadyTenantConnection } = require("../../tenancy/tenantConnectionManager");
const { getTenantAccountingModels } = require("../../tenancy/tenantAccountingModels");
const { companyFrom } = require("../../services/documents/company");
const gstrReportsService = require("../accounting/gstrReports/gstrReports.service");
const profitLossService = require("../accounting/ProfitLoss/profitLoss.service");
const { getTrialBalance } = require("../accounting/journals/trialBalance/trialBalance.service");
const { getBalanceSheet } = require("../accounting/journals/balancesheet/balanceSheet.service");

const ALL_CA_SECTIONS = [
  "summary",
  "gstr1",
  "gstr3b",
  "salesInvoices",
  "salesReturns",
  "purchaseBills",
  "purchaseReturns",
  "expenses",
  "tds",
  "daybook",
  "trialBalance",
  "profitLoss",
  "balanceSheet",
  "bankCash",
];

const SECTION_LABELS = {
  summary: "Executive Summary",
  gstr1: "GSTR-1 (B2B, B2CL, B2CS, CDNR, HSN)",
  gstr3b: "GSTR-3B (Outward & Input ITC Summary)",
  salesInvoices: "Sales Register (Invoices)",
  salesReturns: "Sales Returns & Credit Notes",
  purchaseBills: "Purchase Register (Bills)",
  purchaseReturns: "Purchase Returns & Debit Notes",
  expenses: "Expenses Register",
  tds: "TDS Deductions Register",
  daybook: "Daybook & Journal Vouchers",
  trialBalance: "Trial Balance",
  profitLoss: "Profit & Loss Statement",
  balanceSheet: "Balance Sheet",
  bankCash: "Receipts, Payments & Bank Summary",
};

const toRs = (paise) => Number(((Number(paise) || 0) / 100).toFixed(2));
const num = (v) => Number(v || 0);

const pad = (n) => String(n).padStart(2, "0");

const defaultMonthRange = () => {
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0));
  return {
    fromDate: start.toISOString().slice(0, 10),
    toDate: end.toISOString().slice(0, 10),
  };
};

const parseDateRange = (fromDateInput, toDateInput) => {
  const def = defaultMonthRange();
  const fromDate = String(fromDateInput || def.fromDate).trim().slice(0, 10);
  const toDate = String(toDateInput || def.toDate).trim().slice(0, 10);

  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDate) || !/^\d{4}-\d{2}-\d{2}$/.test(toDate)) {
    const err = new Error("fromDate and toDate must use YYYY-MM-DD format");
    err.statusCode = 400;
    throw err;
  }

  const from = new Date(`${fromDate}T00:00:00.000Z`);
  const to = new Date(`${toDate}T23:59:59.999Z`);

  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) {
    const err = new Error("Invalid date range: fromDate cannot be after toDate");
    err.statusCode = 400;
    throw err;
  }

  return { fromDate, toDate, from, to };
};

const normalizeSections = (input) => {
  if (!Array.isArray(input) || input.length === 0) {
    return [...ALL_CA_SECTIONS];
  }
  const allowed = new Set(ALL_CA_SECTIONS);
  const cleaned = input.map((s) => String(s || "").trim()).filter((s) => allowed.has(s));
  return cleaned.length ? [...new Set(cleaned)] : [...ALL_CA_SECTIONS];
};

const formatDateIso = (d) => {
  if (!d) return "";
  const dt = new Date(d);
  return Number.isNaN(dt.getTime()) ? "" : dt.toISOString().slice(0, 10);
};

const extractCaDataset = async ({
  tenant,
  fromDate: fromDateInput,
  toDate: toDateInput,
  sections: sectionsInput,
}) => {
  const { fromDate, toDate, from, to } = parseDateRange(fromDateInput, toDateInput);
  const sections = normalizeSections(sectionsInput);
  const want = (key) => sections.includes(key) || sections.includes("summary");

  const connection = getReadyTenantConnection(tenant);
  const models = getTenantAccountingModels(connection);
  const tenantId = new mongoose.Types.ObjectId(String(tenant._id));

  const taxConfig = models.TaxConfiguration
    ? await models.TaxConfiguration.findOne({ tenantId }).lean()
    : null;
  const company = companyFrom(tenant, taxConfig);

  const warnings = [];
  const dataset = {
    company,
    period: { fromDate, toDate },
    sections,
    warnings,
    overview: {},
    gstr1: null,
    gstr1Portal: null,
    gstr3b: null,
    salesInvoices: [],
    salesReturns: [],
    purchaseBills: [],
    purchaseReturns: [],
    expenses: [],
    tdsDeductions: [],
    journals: [],
    trialBalance: null,
    profitLoss: null,
    balanceSheet: null,
    bankCash: { banks: [], receipts: [], payments: [] },
  };

  // Core transaction lists for accurate overview & selected sheets
  const [
    salesDocs,
    salesReturnDocs,
    purchaseDocs,
    purchaseReturnDocs,
    expenseDocs,
  ] = await Promise.all([
    want("salesInvoices")
      ? models.SalesInvoice.find({
          tenantId,
          isDeleted: { $ne: true },
          invoiceDate: { $gte: from, $lte: to },
        })
          .sort({ invoiceDate: 1, invoiceNumber: 1 })
          .lean()
      : Promise.resolve([]),
    want("salesReturns")
      ? models.SalesReturn.find({
          tenantId,
          returnDate: { $gte: from, $lte: to },
        })
          .sort({ returnDate: 1, returnNumber: 1 })
          .lean()
      : Promise.resolve([]),
    want("purchaseBills")
      ? models.PurchaseBill.find({
          tenantId,
          status: { $ne: "CANCELLED" },
          billDate: { $gte: from, $lte: to },
        })
          .sort({ billDate: 1, billNumber: 1 })
          .lean()
      : Promise.resolve([]),
    want("purchaseReturns")
      ? models.PurchaseReturn.find({
          tenantId,
          returnDate: { $gte: from, $lte: to },
        })
          .sort({ returnDate: 1, returnNumber: 1 })
          .lean()
      : Promise.resolve([]),
    want("expenses")
      ? models.Expense.find({
          tenantId,
          status: { $ne: "CANCELLED" },
          expenseDate: { $gte: from, $lte: to },
        })
          .sort({ expenseDate: 1, expenseNumber: 1 })
          .lean()
      : Promise.resolve([]),
  ]);

  dataset.salesInvoices = salesDocs.map((d) => ({
    _id: String(d._id),
    invoiceNumber: d.invoiceNumber,
    invoiceDate: formatDateIso(d.invoiceDate),
    dueDate: formatDateIso(d.dueDate),
    customerCode: d.customerCode || "",
    customerName: d.customerName || "",
    customerGstNo: d.customerGstNo || "",
    taxMode: d.taxMode || "NONE",
    status: d.status,
    paymentStatus: d.paymentStatus,
    taxableAmount: toRs(d.taxableAmountPaise),
    cgstAmount: toRs(d.cgstAmountPaise),
    sgstAmount: toRs(d.sgstAmountPaise),
    igstAmount: toRs(d.igstAmountPaise),
    totalAmount: toRs(d.totalAmountPaise),
    paidAmount: toRs(d.paidAmountPaise),
    outstandingAmount: toRs(d.outstandingAmountPaise),
    ewayBillNo: d.ewayBill?.ewayBillNo || "",
    irn: d.eInvoice?.irn || "",
    itemsCount: Array.isArray(d.items) ? d.items.length : 0,
  }));

  dataset.salesReturns = salesReturnDocs.map((d) => ({
    _id: String(d._id),
    returnNumber: d.returnNumber,
    returnDate: formatDateIso(d.returnDate),
    sourceInvoiceNumber: d.sourceInvoiceNumber || "",
    customerName: d.customerName || "",
    taxMode: d.taxMode || "NONE",
    status: d.status || "POSTED",
    taxableAmount: toRs(d.taxableAmountPaise),
    cgstAmount: toRs(d.cgstAmountPaise),
    sgstAmount: toRs(d.sgstAmountPaise),
    igstAmount: toRs(d.igstAmountPaise),
    totalAmount: toRs(d.totalAmountPaise),
    reason: d.reason || "",
  }));

  dataset.purchaseBills = purchaseDocs.map((d) => ({
    _id: String(d._id),
    billNumber: d.billNumber,
    supplierInvoiceNumber: d.supplierInvoiceNumber || "",
    billDate: formatDateIso(d.billDate),
    supplierCode: d.supplierCode || "",
    supplierName: d.supplierName || "",
    supplierGstNo: d.supplierGstNo || "",
    taxMode: d.taxMode || "NONE",
    status: d.status,
    paymentStatus: d.paymentStatus,
    taxableAmount: toRs(d.taxableAmountPaise),
    cgstAmount: toRs(d.cgstAmountPaise),
    sgstAmount: toRs(d.sgstAmountPaise),
    igstAmount: toRs(d.igstAmountPaise),
    tdsAmount: toRs(d.tdsAmountPaise),
    totalAmount: toRs(d.totalAmountPaise),
    paidAmount: toRs(d.paidAmountPaise),
    outstandingAmount: toRs(d.outstandingAmountPaise),
  }));

  dataset.purchaseReturns = purchaseReturnDocs.map((d) => ({
    _id: String(d._id),
    returnNumber: d.returnNumber,
    returnDate: formatDateIso(d.returnDate),
    billNumber: d.billNumber || "",
    supplierName: d.supplierName || "",
    taxMode: d.taxMode || "NONE",
    status: d.status || "POSTED",
    taxableAmount: toRs(d.taxableAmountPaise),
    cgstAmount: toRs(d.cgstAmountPaise),
    sgstAmount: toRs(d.sgstAmountPaise),
    igstAmount: toRs(d.igstAmountPaise),
    totalAmount: toRs(d.totalAmountPaise),
    reason: d.reason || "",
  }));

  dataset.expenses = expenseDocs.map((d) => ({
    _id: String(d._id),
    expenseNumber: d.expenseNumber,
    expenseDate: formatDateIso(d.expenseDate),
    status: d.status,
    paymentMode: d.paymentMode,
    paymentMethod: d.paymentMethod || "",
    payee: d.payeeName || d.supplierName || "",
    referenceNumber: d.referenceNumber || "",
    taxableTotal: toRs(d.taxableTotalPaise),
    taxTotal: toRs(d.taxTotalPaise),
    tdsAmount: toRs(d.tdsAmountPaise),
    totalAmount: toRs(d.totalAmountPaise),
    notes: d.notes || "",
  }));

  // GSTR-1 & GSTR-3B
  if (want("gstr1")) {
    try {
      const [b2b, b2cl, b2cs, cdnr, cdnur, hsn] = await Promise.all([
        gstrReportsService.getGstr1({ tenant, fromDate, toDate, section: "B2B", exportAll: "true" }),
        gstrReportsService.getGstr1({ tenant, fromDate, toDate, section: "B2CL", exportAll: "true" }),
        gstrReportsService.getGstr1({ tenant, fromDate, toDate, section: "B2CS", exportAll: "true" }),
        gstrReportsService.getGstr1({ tenant, fromDate, toDate, section: "CDNR", exportAll: "true" }),
        gstrReportsService.getGstr1({ tenant, fromDate, toDate, section: "CDNUR", exportAll: "true" }),
        gstrReportsService.getGstr1({ tenant, fromDate, toDate, section: "HSN", exportAll: "true" }),
      ]);
      dataset.gstr1 = {
        summary: b2b.summary,
        sectionCounts: b2b.sectionCounts,
        rateSummary: b2b.rateSummary || [],
        nilExempt: b2b.nilExempt || {},
        b2b: b2b.rows || [],
        b2cl: b2cl.rows || [],
        b2cs: b2cs.rows || [],
        cdnr: cdnr.rows || [],
        cdnur: cdnur.rows || [],
        hsn: hsn.rows || [],
      };

      if (fromDate.slice(0, 7) === toDate.slice(0, 7)) {
        try {
          const jsonRes = await gstrReportsService.getGstr1({
            tenant,
            fromDate,
            toDate,
            format: "json",
          });
          dataset.gstr1Portal = jsonRes?.portal || null;
        } catch (err) {
          warnings.push(`GSTR-1 Portal JSON note: ${err.message}`);
        }
      }
    } catch (err) {
      warnings.push(`GSTR-1 skipped: ${err.message}`);
    }
  }

  if (want("gstr3b")) {
    try {
      dataset.gstr3b = await gstrReportsService.getGstr3b({ tenant, fromDate, toDate });
    } catch (err) {
      warnings.push(`GSTR-3B note: ${err.message}`);
    }
  }

  // TDS Deductions
  if (sections.includes("tds") && models.TdsDeduction) {
    const tdsDocs = await models.TdsDeduction.find({
      tenantId,
      deductionDate: { $gte: from, $lte: to },
    })
      .sort({ deductionDate: 1 })
      .lean();
    dataset.tdsDeductions = tdsDocs.map((t) => ({
      deductionNumber: t.deductionNumber,
      deductionDate: formatDateIso(t.deductionDate),
      financialYear: t.financialYear,
      section: t.section,
      partyName: t.partyName,
      pan: t.pan || "",
      deducteeType: t.deducteeType,
      baseAmount: toRs(t.baseAmountPaise),
      ratePercent: num(t.ratePercent),
      tdsAmount: toRs(t.tdsPaise),
      depositStatus: t.depositStatus,
      sourceType: t.sourceType,
      sourceNumber: t.sourceNumber,
    }));
  }

  // Daybook / Journals
  if (sections.includes("daybook") && models.Journal) {
    const journalDocs = await models.Journal.find({
      tenantId,
      postingDate: { $gte: from, $lte: to },
    })
      .sort({ postingDate: 1, journalNumber: 1 })
      .limit(5000)
      .lean();

    dataset.journals = journalDocs.map((j) => ({
      _id: String(j._id),
      journalNumber: j.journalNumber,
      postingDate: formatDateIso(j.postingDate),
      sourceType: j.sourceType || "MANUAL_JOURNAL",
      sourceNumber: j.sourceNumber || "",
      narration: j.narration || "",
      totalDebit: toRs(j.totalDebitPaise),
      totalCredit: toRs(j.totalCreditPaise),
      lines: (j.lines || []).map((l) => ({
        ledgerCode: l.ledgerCode,
        ledgerName: l.ledgerName,
        debit: toRs(l.debitPaise),
        credit: toRs(l.creditPaise),
        narration: l.narration || "",
      })),
    }));
  }

  // Trial Balance, P&L, Balance Sheet
  if (want("trialBalance")) {
    try {
      dataset.trialBalance = await getTrialBalance({
        tenant,
        connection,
        query: { asOfDate: toDate, includeZero: "false" },
      });
    } catch (err) {
      warnings.push(`Trial Balance note: ${err.message}`);
    }
  }

  if (want("profitLoss")) {
    try {
      const pl = await profitLossService.getProfitLoss({
        tenant,
        fromDate,
        toDate,
        compare: "false",
      });
      const plRows = pl?.rows || [];
      let totalIncomePaise = 0;
      let totalExpensePaise = 0;
      for (const r of plRows) {
        if (r.nature === "INCOME") totalIncomePaise += num(r.amountPaise);
        else totalExpensePaise += num(r.amountPaise);
      }
      dataset.profitLoss = {
        period: pl?.data?.period || { fromDate, toDate },
        rows: plRows.map((r) => ({
          ...r,
          amount: toRs(r.amountPaise),
        })),
        totals: {
          income: toRs(totalIncomePaise),
          expense: toRs(totalExpensePaise),
          netProfit: toRs(totalIncomePaise - totalExpensePaise),
        },
      };
    } catch (err) {
      warnings.push(`Profit & Loss note: ${err.message}`);
    }
  }

  if (want("balanceSheet")) {
    try {
      dataset.balanceSheet = await getBalanceSheet({
        tenant,
        connection,
        query: { asOfDate: toDate, includeZero: "false" },
      });
    } catch (err) {
      warnings.push(`Balance Sheet note: ${err.message}`);
    }
  }

  // Bank & Cash Receipts / Payments
  if (sections.includes("bankCash")) {
    const [banks, receipts, payments] = await Promise.all([
      models.Bank
        ? models.Bank.find({ tenantId, isDeleted: { $ne: true } }).lean()
        : Promise.resolve([]),
      models.CustomerReceipt
        ? models.CustomerReceipt.find({
            tenantId,
            receiptDate: { $gte: from, $lte: to },
          })
            .sort({ receiptDate: 1 })
            .lean()
        : Promise.resolve([]),
      models.SupplierPayment
        ? models.SupplierPayment.find({
            tenantId,
            paymentDate: { $gte: from, $lte: to },
          })
            .sort({ paymentDate: 1 })
            .lean()
        : Promise.resolve([]),
    ]);

    dataset.bankCash = {
      banks: banks.map((b) => ({
        bankCode: b.bankCode,
        accountName: b.accountName,
        bankName: b.bankName,
        accountNumber: b.accountNumber,
        ifscCode: b.ifscCode,
        accountType: b.accountType,
        status: b.status,
      })),
      receipts: receipts.map((r) => ({
        receiptNumber: r.receiptNumber,
        receiptDate: formatDateIso(r.receiptDate),
        customerName: r.customerName,
        method: r.receiptMethod,
        ledgerName: r.receiptLedgerName,
        amount: toRs(r.amountPaise),
        referenceNumber: r.referenceNumber || "",
      })),
      payments: payments.map((p) => ({
        paymentNumber: p.paymentNumber,
        paymentDate: formatDateIso(p.paymentDate),
        supplierName: p.supplierName,
        method: p.paymentMethod,
        ledgerName: p.paymentLedgerName,
        amount: toRs(p.amountPaise),
        referenceNumber: p.referenceNumber || "",
      })),
    };
  }

  // Executive KPIs
  const activeSales = dataset.salesInvoices.filter((s) => s.status !== "CANCELLED");
  const totalSales = activeSales.reduce((s, r) => s + r.totalAmount, 0);
  const totalSalesTax = activeSales.reduce(
    (s, r) => s + r.cgstAmount + r.sgstAmount + r.igstAmount,
    0,
  );
  const totalSalesReturns = dataset.salesReturns.reduce((s, r) => s + r.totalAmount, 0);
  const totalPurchases = dataset.purchaseBills.reduce((s, r) => s + r.totalAmount, 0);
  const totalPurchaseItc = dataset.purchaseBills.reduce(
    (s, r) => s + r.cgstAmount + r.sgstAmount + r.igstAmount,
    0,
  );
  const totalPurchaseReturns = dataset.purchaseReturns.reduce((s, r) => s + r.totalAmount, 0);
  const approvedExpenses = dataset.expenses.filter((e) => e.status === "APPROVED");
  const totalExpenses = approvedExpenses.reduce((s, r) => s + r.totalAmount, 0);

  dataset.overview = {
    salesCount: activeSales.length,
    salesTotal: Number(totalSales.toFixed(2)),
    salesTax: Number(totalSalesTax.toFixed(2)),
    salesReturnsCount: dataset.salesReturns.length,
    salesReturnsTotal: Number(totalSalesReturns.toFixed(2)),
    purchaseCount: dataset.purchaseBills.length,
    purchaseTotal: Number(totalPurchases.toFixed(2)),
    purchaseItc: Number(totalPurchaseItc.toFixed(2)),
    purchaseReturnsCount: dataset.purchaseReturns.length,
    purchaseReturnsTotal: Number(totalPurchaseReturns.toFixed(2)),
    expenseCount: approvedExpenses.length,
    expenseTotal: Number(totalExpenses.toFixed(2)),
    tdsCount: dataset.tdsDeductions.length,
    journalCount: dataset.journals.length,
    netGstPayable: Number((totalSalesTax - totalPurchaseItc).toFixed(2)),
    netProfit: dataset.profitLoss?.totals?.netProfit ?? null,
    trialBalanceBalanced: dataset.trialBalance?.totals?.isBalanced ?? null,
    gstr1Summary: dataset.gstr1?.summary
      ? {
          invoiceCount: dataset.gstr1.summary.invoiceCount || 0,
          creditNoteCount: dataset.gstr1.summary.creditNoteCount || 0,
          taxable: toRs(dataset.gstr1.summary.taxablePaise),
          totalTax: toRs(dataset.gstr1.summary.totalTaxPaise),
          invoiceValue: toRs(dataset.gstr1.summary.invoiceValuePaise),
        }
      : null,
  };

  return dataset;
};

module.exports = {
  ALL_CA_SECTIONS,
  SECTION_LABELS,
  extractCaDataset,
  parseDateRange,
  normalizeSections,
  toRs,
};
