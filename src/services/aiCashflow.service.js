const mongoose = require("mongoose");
const Tenant = require("../models/Tenant");
const {
  ensureTenantConnection,
  getReadyTenantConnection,
} = require("../tenancy/tenantConnectionManager");
const { getTenantAccountingModels } = require("../tenancy/tenantAccountingModels");

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatYmdUtc(d) {
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function getTodayIstYmd() {
  return formatYmdUtc(new Date(Date.now() + IST_OFFSET_MS));
}

/**
 * Parses a date or named period ("today", "yesterday", "week", "month", "last_month", "fy")
 * into inclusive UTC date-only bounds matching how TrueBill stores transaction dates.
 */
function getDayRange(dateOrPeriod) {
  const raw = String(dateOrPeriod || "").trim().toLowerCase();
  const todayYmd = getTodayIstYmd();
  const [y, m, d] = todayYmd.split("-").map(Number);

  let startYmd = todayYmd;
  let endYmd = todayYmd;
  let label = todayYmd;

  if (!raw || raw === "today") {
    startYmd = todayYmd;
    endYmd = todayYmd;
    label = todayYmd;
  } else if (raw === "yesterday") {
    const dt = new Date(Date.UTC(y, m - 1, d - 1));
    startYmd = endYmd = label = formatYmdUtc(dt);
  } else if (raw === "week" || raw === "this_week" || raw === "this week" || raw === "7d" || raw === "last 7 days") {
    const dt = new Date(Date.UTC(y, m - 1, d - 6));
    startYmd = formatYmdUtc(dt);
    endYmd = todayYmd;
    label = `${startYmd} to ${endYmd}`;
  } else if (raw === "month" || raw === "this_month" || raw === "this month") {
    startYmd = `${y}-${pad2(m)}-01`;
    endYmd = todayYmd;
    label = `${startYmd} to ${endYmd}`;
  } else if (raw === "last_month" || raw === "last month") {
    const s = new Date(Date.UTC(y, m - 2, 1));
    const e = new Date(Date.UTC(y, m - 1, 0));
    startYmd = formatYmdUtc(s);
    endYmd = formatYmdUtc(e);
    label = `${startYmd} to ${endYmd}`;
  } else if (raw === "fy" || raw === "year" || raw === "this_year" || raw === "this year") {
    const fyYear = m >= 4 ? y : y - 1;
    startYmd = `${fyYear}-04-01`;
    endYmd = todayYmd;
    label = `${startYmd} to ${endYmd}`;
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    startYmd = endYmd = label = raw;
  } else {
    const parsed = new Date(dateOrPeriod);
    if (!Number.isNaN(parsed.getTime())) {
      const ist = new Date(parsed.getTime() + IST_OFFSET_MS);
      startYmd = endYmd = label = formatYmdUtc(ist);
    }
  }

  const startOfDay = new Date(`${startYmd}T00:00:00.000Z`);
  const endOfDay = new Date(`${endYmd}T23:59:59.999Z`);

  return {
    startOfDay,
    endOfDay,
    dateString: label,
    startYmd,
    endYmd,
  };
}

/**
 * Resolves the active tenant and returns { tenant, tenantId, models }.
 */
async function resolveTenantAndModels(tenantId) {
  let tenant = null;
  if (tenantId && mongoose.isValidObjectId(tenantId)) {
    tenant = await Tenant.findById(tenantId)
      .select("+externalMongoUriEncrypted")
      .lean();
  }
  if (!tenant) {
    tenant = await Tenant.findOne({ isActive: true, isDeleted: { $ne: true } })
      .select("+externalMongoUriEncrypted")
      .lean();
  }
  if (!tenant) {
    throw new Error("Active tenant not found");
  }

  await ensureTenantConnection(tenant);
  const connection = getReadyTenantConnection(tenant);
  const models = getTenantAccountingModels(connection);
  return {
    tenant,
    tenantId: new mongoose.Types.ObjectId(tenant._id),
    models,
  };
}

/**
 * Calculates complete cashflow, sales & purchases for a tenant in its dedicated/shared DB.
 */
async function calculateCashflow({ tenantId, date } = {}) {
  const { startOfDay, endOfDay, dateString } = getDayRange(date);
  const { tenantId: targetTenantId, models } = await resolveTenantAndModels(tenantId);

  const baseFilter = {
    tenantId: targetTenantId,
    isDeleted: { $ne: true },
  };
  const notCancelled = { $nin: ["CANCELLED", "cancelled", "REJECTED", "rejected"] };

  // 1. Inflows: Customer Receipts
  let receiptCashPaise = 0;
  let receiptBankPaise = 0;
  let receiptTotalPaise = 0;
  let receiptCount = 0;

  try {
    const receipts = await models.CustomerReceipt.find({
      ...baseFilter,
      receiptDate: { $gte: startOfDay, $lte: endOfDay },
      status: notCancelled,
    }).lean();

    receiptCount = receipts.length;
    for (const r of receipts) {
      const paise = Number(r.amountPaise || 0);
      receiptTotalPaise += paise;
      if (r.receiptLedgerType === "CASH" || r.receiptMethod === "CASH") {
        receiptCashPaise += paise;
      } else {
        receiptBankPaise += paise;
      }
    }
  } catch (err) {
    console.error("AI Cashflow: CustomerReceipt query error:", err.message);
  }

  // 2. Outflows: Supplier Payments
  let paymentCashPaise = 0;
  let paymentBankPaise = 0;
  let paymentTotalPaise = 0;
  let paymentCount = 0;

  try {
    const payments = await models.SupplierPayment.find({
      ...baseFilter,
      paymentDate: { $gte: startOfDay, $lte: endOfDay },
      status: notCancelled,
    }).lean();

    paymentCount = payments.length;
    for (const p of payments) {
      const paise = Number(p.amountPaise || 0);
      paymentTotalPaise += paise;
      if (p.paymentLedgerType === "CASH" || p.paymentMethod === "CASH") {
        paymentCashPaise += paise;
      } else {
        paymentBankPaise += paise;
      }
    }
  } catch (err) {
    console.error("AI Cashflow: SupplierPayment query error:", err.message);
  }

  // 3. Outflows: Expenses
  let expenseTotalPaise = 0;
  let expenseCount = 0;

  try {
    const expenses = await models.Expense.find({
      ...baseFilter,
      expenseDate: { $gte: startOfDay, $lte: endOfDay },
      status: notCancelled,
    }).lean();

    expenseCount = expenses.length;
    for (const exp of expenses) {
      expenseTotalPaise += Number(exp.totalAmountPaise || exp.totalPaise || 0);
    }
  } catch (err) {
    console.error("AI Cashflow: Expense query error:", err.message);
  }

  // 4. Sales Invoices
  let salesTotalPaise = 0;
  let salesPaidPaise = 0;
  let salesCount = 0;
  try {
    const invoices = await models.SalesInvoice.find({
      ...baseFilter,
      invoiceDate: { $gte: startOfDay, $lte: endOfDay },
      status: notCancelled,
    }).lean();

    salesCount = invoices.length;
    for (const inv of invoices) {
      salesTotalPaise += Number(inv.totalAmountPaise || 0);
      salesPaidPaise += Number(inv.paidAmountPaise || 0);
    }
  } catch (err) {
    console.error("AI Cashflow: SalesInvoice query error:", err.message);
  }

  // 5. Purchase Bills
  let purchaseTotalPaise = 0;
  let purchaseCount = 0;
  try {
    const bills = await models.PurchaseBill.find({
      ...baseFilter,
      billDate: { $gte: startOfDay, $lte: endOfDay },
      status: notCancelled,
    }).lean();

    purchaseCount = bills.length;
    for (const b of bills) {
      purchaseTotalPaise += Number(b.totalAmountPaise || 0);
    }
  } catch (err) {
    console.error("AI Cashflow: PurchaseBill query error:", err.message);
  }

  const totalInflowRupees = receiptTotalPaise / 100;
  const totalOutflowRupees = (paymentTotalPaise + expenseTotalPaise) / 100;
  const netCashflowRupees = totalInflowRupees - totalOutflowRupees;
  const totalSalesRupees = salesTotalPaise / 100;
  const totalPurchaseRupees = purchaseTotalPaise / 100;

  const cashInflowRupees = receiptCashPaise / 100;
  const bankInflowRupees = receiptBankPaise / 100;
  const supplierPaymentRupees = paymentTotalPaise / 100;
  const expenseRupees = expenseTotalPaise / 100;

  const isPositive = netCashflowRupees >= 0;
  const statusEmoji = isPositive ? "🟢" : "🔴";
  const trend = isPositive ? "Positive Surplus" : "Net Deficit";

  const whatsappMessage = [
    `📊 *Business & Cash Flow Summary (${dateString})*`,
    ``,
    `🧾 *Sales:* ₹${totalSalesRupees.toLocaleString("en-IN")} (${salesCount} invoice${salesCount === 1 ? "" : "s"})`,
    `🛒 *Purchases:* ₹${totalPurchaseRupees.toLocaleString("en-IN")} (${purchaseCount} bill${purchaseCount === 1 ? "" : "s"})`,
    ``,
    `📥 *Total Inflow:* ₹${totalInflowRupees.toLocaleString("en-IN")}`,
    `   • Cash: ₹${cashInflowRupees.toLocaleString("en-IN")}`,
    `   • Bank / UPI: ₹${bankInflowRupees.toLocaleString("en-IN")}`,
    `   • Receipts: ${receiptCount}`,
    ``,
    `📤 *Total Outflow:* ₹${totalOutflowRupees.toLocaleString("en-IN")}`,
    `   • Supplier Payments: ₹${supplierPaymentRupees.toLocaleString("en-IN")} (${paymentCount})`,
    `   • Expenses: ₹${expenseRupees.toLocaleString("en-IN")} (${expenseCount})`,
    ``,
    `${statusEmoji} *Net Cash Flow:* ₹${netCashflowRupees.toLocaleString("en-IN")} (${trend})`,
  ].join("\n");

  return {
    date: dateString,
    inflow: {
      total: totalInflowRupees,
      cash: cashInflowRupees,
      bank: bankInflowRupees,
      receiptCount,
    },
    outflow: {
      total: totalOutflowRupees,
      supplierPayments: supplierPaymentRupees,
      expenses: expenseRupees,
      paymentCount,
      expenseCount,
    },
    netCashflow: netCashflowRupees,
    sales: {
      total: totalSalesRupees,
      paid: salesPaidPaise / 100,
      invoiceCount: salesCount,
    },
    purchases: {
      total: totalPurchaseRupees,
      billCount: purchaseCount,
    },
    status: trend,
    whatsappMessage,
  };
}

module.exports = {
  calculateCashflow,
  getDayRange,
  getTodayIstYmd,
  resolveTenantAndModels,
};
