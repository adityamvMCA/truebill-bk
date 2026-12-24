const mongoose = require("mongoose");
const Tenant = require("../models/Tenant");
const {
  calculateCashflow,
  getDayRange,
  getTodayIstYmd,
  resolveTenantAndModels,
} = require("./aiCashflow.service");

function escapeRegex(str) {
  return String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const NOT_CANCELLED = { $nin: ["CANCELLED", "cancelled", "REJECTED", "rejected"] };
const NOT_DELETED = { $ne: true };
const inr = (rupees) => `₹${Number(rupees || 0).toLocaleString("en-IN")}`;
const dateStr = (d) => (d ? new Date(d).toISOString().slice(0, 10) : "-");

async function getTenantModels(tenantId) {
  return resolveTenantAndModels(tenantId);
}

/**
 * 1. Customer Outstanding Balance (Supports single customer or admin overview)
 */
async function getCustomerOutstanding({ tenantId, customerName, customerId }) {
  const { tenantId: tId, models } = await getTenantModels(tenantId);
  const baseMatch = {
    tenantId: tId,
    isDeleted: NOT_DELETED,
    paymentStatus: { $ne: "PAID" },
    status: NOT_CANCELLED,
  };

  if (customerId && mongoose.isObjectIdOrHexString(customerId)) {
    baseMatch.customerId = new mongoose.Types.ObjectId(customerId);
  } else if (customerName) {
    const rx = new RegExp(escapeRegex(customerName), "i");
    baseMatch.$or = [{ customerName: rx }, { customerCode: rx }];
  }

  const invoices = await models.SalesInvoice.find(baseMatch)
    .select("invoiceNumber customerName customerCode invoiceDate totalAmountPaise paidAmountPaise paymentStatus")
    .sort({ invoiceDate: -1 })
    .lean();

  if ((customerId || customerName) && invoices.length > 0) {
    let totalOutstandingPaise = 0;
    const unpaidList = [];

    for (const inv of invoices) {
      const balance = Math.max(0, Number(inv.totalAmountPaise || 0) - Number(inv.paidAmountPaise || 0));
      if (balance > 0) {
        totalOutstandingPaise += balance;
        unpaidList.push({
          invoiceNumber: inv.invoiceNumber,
          date: dateStr(inv.invoiceDate),
          balanceRupees: balance / 100,
        });
      }
    }

    const matchedCustomerName = invoices[0].customerName;
    const totalRupees = totalOutstandingPaise / 100;

    return {
      found: true,
      customerName: matchedCustomerName,
      totalOutstanding: totalRupees,
      unpaidInvoicesCount: unpaidList.length,
      unpaidInvoices: unpaidList.slice(0, 5),
      summary: `👤 *${matchedCustomerName}*\n💰 Total Pending: *${inr(totalRupees)}*\n📄 Unpaid Invoices: *${unpaidList.length}*`,
    };
  }

  if (customerId || customerName) {
    return {
      found: true,
      customerName: customerName || "Customer",
      totalOutstanding: 0,
      unpaidInvoicesCount: 0,
      unpaidInvoices: [],
      summary: `✅ No pending payments found for *${customerName || "your account"}*. All invoices are fully paid!`,
    };
  }

  const grouped = await models.SalesInvoice.aggregate([
    { $match: baseMatch },
    {
      $project: {
        customerName: 1,
        balancePaise: {
          $max: [0, { $subtract: ["$totalAmountPaise", { $ifNull: ["$paidAmountPaise", 0] }] }],
        },
      },
    },
    { $match: { balancePaise: { $gt: 0 } } },
    {
      $group: {
        _id: "$customerName",
        totalDuePaise: { $sum: "$balancePaise" },
        invoiceCount: { $sum: 1 },
      },
    },
    { $sort: { totalDuePaise: -1 } },
    { $limit: 10 },
  ]);

  let grandTotalDuePaise = 0;
  const topDebtors = grouped.map((g) => {
    grandTotalDuePaise += g.totalDuePaise;
    return {
      customerName: g._id,
      amountRupees: g.totalDuePaise / 100,
      invoiceCount: g.invoiceCount,
    };
  });

  return {
    found: topDebtors.length > 0,
    totalReceivable: grandTotalDuePaise / 100,
    topCustomers: topDebtors,
    summary: `Total Outstanding Receivables from Customers: *${inr(grandTotalDuePaise / 100)}* across ${topDebtors.length} key customer(s).`,
  };
}

/**
 * 2. Supplier Outstanding Balance (Payables)
 */
async function getSupplierOutstanding({ tenantId, supplierName, supplierId }) {
  const { tenantId: tId, models } = await getTenantModels(tenantId);
  const baseMatch = {
    tenantId: tId,
    isDeleted: NOT_DELETED,
    paymentStatus: { $nin: ["PAID", "SETTLED"] },
    status: NOT_CANCELLED,
  };

  if (supplierId && mongoose.isObjectIdOrHexString(supplierId)) {
    baseMatch.supplierId = new mongoose.Types.ObjectId(supplierId);
  } else if (supplierName) {
    const rx = new RegExp(escapeRegex(supplierName), "i");
    baseMatch.$or = [{ supplierName: rx }, { supplierCode: rx }];
  }

  const bills = await models.PurchaseBill.find(baseMatch)
    .select("billNumber supplierName supplierCode billDate totalAmountPaise paidAmountPaise paymentStatus")
    .sort({ billDate: -1 })
    .lean();

  if ((supplierId || supplierName) && bills.length > 0) {
    let totalDuePaise = 0;
    const unpaidList = [];

    for (const b of bills) {
      const balance = Math.max(0, Number(b.totalAmountPaise || 0) - Number(b.paidAmountPaise || 0));
      if (balance > 0) {
        totalDuePaise += balance;
        unpaidList.push({
          billNumber: b.billNumber,
          date: dateStr(b.billDate),
          balanceRupees: balance / 100,
        });
      }
    }

    const matchedSupplierName = bills[0].supplierName;
    const totalRupees = totalDuePaise / 100;

    return {
      found: true,
      supplierName: matchedSupplierName,
      totalOutstanding: totalRupees,
      unpaidBillsCount: unpaidList.length,
      unpaidBills: unpaidList.slice(0, 5),
      summary: `You owe Supplier *${matchedSupplierName}* a total of *${inr(totalRupees)}* across ${unpaidList.length} bill(s).`,
    };
  }

  if (supplierId || supplierName) {
    return {
      found: true,
      supplierName: supplierName || "Supplier",
      totalOutstanding: 0,
      unpaidBillsCount: 0,
      unpaidBills: [],
      summary: `✅ No pending payable bills for *${supplierName || "this supplier"}*.`,
    };
  }

  const grouped = await models.PurchaseBill.aggregate([
    { $match: baseMatch },
    {
      $project: {
        supplierName: 1,
        balancePaise: {
          $max: [0, { $subtract: ["$totalAmountPaise", { $ifNull: ["$paidAmountPaise", 0] }] }],
        },
      },
    },
    { $match: { balancePaise: { $gt: 0 } } },
    {
      $group: {
        _id: "$supplierName",
        totalDuePaise: { $sum: "$balancePaise" },
        billCount: { $sum: 1 },
      },
    },
    { $sort: { totalDuePaise: -1 } },
    { $limit: 10 },
  ]);

  let grandTotalDuePaise = 0;
  const topPayables = grouped.map((g) => {
    grandTotalDuePaise += g.totalDuePaise;
    return {
      supplierName: g._id,
      amountRupees: g.totalDuePaise / 100,
      billCount: g.billCount,
    };
  });

  return {
    found: topPayables.length > 0,
    totalPayable: grandTotalDuePaise / 100,
    topSuppliers: topPayables,
    summary: `Total Outstanding Payables to Suppliers: *${inr(grandTotalDuePaise / 100)}*.`,
  };
}

/**
 * 3. Low Stock Alerts
 */
async function getLowStockItems({ tenantId }) {
  const { tenantId: tId, models } = await getTenantModels(tenantId);
  const products = await models.Product.find({
    tenantId: tId,
    isDeleted: NOT_DELETED,
    status: "ACTIVE",
    trackInventory: true,
    $expr: {
      $lte: [{ $ifNull: ["$currentStock", 0] }, { $ifNull: ["$reorderLevel", 5] }],
    },
  })
    .select("name productCode currentStock reorderLevel unit salePrice")
    .sort({ currentStock: 1 })
    .limit(15)
    .lean();

  const items = products.map((p) => ({
    name: p.name,
    code: p.productCode,
    stock: p.currentStock || 0,
    reorderLevel: p.reorderLevel || 0,
    unit: p.unit || "NOS",
  }));

  return {
    count: items.length,
    items,
    summary:
      items.length > 0
        ? `⚠️ Found *${items.length}* item(s) running low on stock!`
        : `✅ All items have healthy stock levels. No low stock alerts right now.`,
  };
}

/**
 * 4. Specific Product Stock & Price Check (matches name OR productCode)
 */
async function getProductStock({ tenantId, productName }) {
  if (!productName) return { found: false, summary: "Please specify a product name or code." };

  const { tenantId: tId, models } = await getTenantModels(tenantId);
  const rx = new RegExp(escapeRegex(productName.trim()), "i");
  const products = await models.Product.find({
    tenantId: tId,
    isDeleted: NOT_DELETED,
    $or: [{ name: rx }, { productCode: rx }, { category: rx }],
  })
    .select("name productCode currentStock reorderLevel unit salePrice purchasePrice gstRate hsnSacCode")
    .limit(8)
    .lean();

  if (!products || products.length === 0) {
    return { found: false, summary: `No product found matching "${productName}".` };
  }

  const items = products.map((p) => ({
    code: p.productCode,
    name: p.name,
    stock: p.currentStock || 0,
    unit: p.unit || "NOS",
    salePrice: p.salePrice || 0,
    purchasePrice: p.purchasePrice || 0,
    gstRate: p.gstRate || 0,
  }));

  return {
    found: true,
    items,
    summary: items
      .map(
        (i) =>
          `📦 *${i.name}* (${i.code}): Stock = *${i.stock} ${i.unit}* | Sale: ₹${i.salePrice} | Purchase: ₹${i.purchasePrice} | GST: ${i.gstRate}%`,
      )
      .join("\n"),
  };
}

/**
 * 5. Vendor / Customer Complete Information & Last Paid Amount
 */
async function getPartyDetails({ tenantId, name }) {
  if (!name) return { found: false, summary: "Please specify a customer or vendor name/code." };

  const { tenantId: tId, models } = await getTenantModels(tenantId);
  const rx = new RegExp(escapeRegex(name.trim()), "i");

  const supplier = await models.Supplier.findOne({
    tenantId: tId,
    isDeleted: NOT_DELETED,
    $or: [{ supplierName: rx }, { supplierCode: rx }, { contactPerson: rx }],
  }).lean();

  if (supplier) {
    const lastPayment = await models.SupplierPayment.findOne({
      tenantId: tId,
      isDeleted: NOT_DELETED,
      $or: [{ supplierId: supplier._id }, { supplierName: rx }],
    })
      .sort({ paymentDate: -1, createdAt: -1 })
      .lean();

    const unpaidBills = await models.PurchaseBill.find({
      tenantId: tId,
      isDeleted: NOT_DELETED,
      $or: [{ supplierId: supplier._id }, { supplierName: rx }],
      paymentStatus: { $nin: ["PAID", "SETTLED"] },
      status: NOT_CANCELLED,
    }).lean();

    let totalDuePaise = 0;
    for (const b of unpaidBills) {
      totalDuePaise += Math.max(0, Number(b.totalAmountPaise || 0) - Number(b.paidAmountPaise || 0));
    }

    const lastPaidRupees = lastPayment ? Number(lastPayment.amountPaise || 0) / 100 : 0;
    const lastPaidDate = dateStr(lastPayment?.paymentDate);

    const summaryLines = [
      `🏭 *Vendor / Supplier Profile: ${supplier.supplierName}* (${supplier.supplierCode})`,
      supplier.contactPerson ? `• *Contact:* ${supplier.contactPerson}` : null,
      supplier.phone ? `• *Phone:* ${supplier.phone}` : null,
      supplier.email ? `• *Email:* ${supplier.email}` : null,
      supplier.gstNo ? `• *GSTIN:* ${supplier.gstNo}` : null,
      supplier.city ? `• *Location:* ${supplier.city}${supplier.state ? ", " + supplier.state : ""}` : null,
      ``,
      `💰 *Total Amount We Owe:* ${inr(totalDuePaise / 100)}`,
      lastPayment
        ? `💸 *Last Paid Amount:* ${inr(lastPaidRupees)} on ${lastPaidDate} (via ${lastPayment.paymentMethod || "Bank"})`
        : `💸 *Last Paid Amount:* No previous payment recorded.`,
      `📄 *Pending Bills:* ${unpaidBills.length}`,
    ].filter(Boolean);

    return {
      found: true,
      type: "SUPPLIER",
      code: supplier.supplierCode,
      name: supplier.supplierName,
      phone: supplier.phone,
      gstNo: supplier.gstNo,
      outstandingDue: totalDuePaise / 100,
      lastPayment: lastPayment
        ? {
            amount: lastPaidRupees,
            date: lastPaidDate,
            method: lastPayment.paymentMethod,
            number: lastPayment.paymentNumber,
          }
        : null,
      summary: summaryLines.join("\n"),
    };
  }

  const customer = await models.Customer.findOne({
    tenantId: tId,
    isDeleted: NOT_DELETED,
    $or: [{ customerName: rx }, { customerCode: rx }, { contactPerson: rx }],
  }).lean();

  if (customer) {
    const lastReceipt = await models.CustomerReceipt.findOne({
      tenantId: tId,
      isDeleted: NOT_DELETED,
      $or: [{ customerId: customer._id }, { customerName: rx }],
    })
      .sort({ receiptDate: -1, createdAt: -1 })
      .lean();

    const unpaidInvoices = await models.SalesInvoice.find({
      tenantId: tId,
      isDeleted: NOT_DELETED,
      $or: [{ customerId: customer._id }, { customerName: rx }],
      paymentStatus: { $ne: "PAID" },
      status: NOT_CANCELLED,
    }).lean();

    let totalDuePaise = 0;
    for (const inv of unpaidInvoices) {
      totalDuePaise += Math.max(0, Number(inv.totalAmountPaise || 0) - Number(inv.paidAmountPaise || 0));
    }

    const lastReceivedRupees = lastReceipt ? Number(lastReceipt.amountPaise || 0) / 100 : 0;
    const lastReceiptDate = dateStr(lastReceipt?.receiptDate);

    const summaryLines = [
      `👤 *Customer Profile: ${customer.customerName}* (${customer.customerCode})`,
      customer.contactPerson ? `• *Contact:* ${customer.contactPerson}` : null,
      customer.phone ? `• *Phone:* ${customer.phone}` : null,
      customer.email ? `• *Email:* ${customer.email}` : null,
      customer.gstNo ? `• *GSTIN:* ${customer.gstNo}` : null,
      customer.city ? `• *Location:* ${customer.city}${customer.state ? ", " + customer.state : ""}` : null,
      ``,
      `💰 *Total Outstanding Balance:* ${inr(totalDuePaise / 100)}`,
      lastReceipt
        ? `📥 *Last Paid by Customer:* ${inr(lastReceivedRupees)} on ${lastReceiptDate} (via ${lastReceipt.receiptMethod || "Bank"})`
        : `📥 *Last Paid by Customer:* No previous receipt recorded.`,
      `📄 *Unpaid Invoices:* ${unpaidInvoices.length}`,
    ].filter(Boolean);

    return {
      found: true,
      type: "CUSTOMER",
      code: customer.customerCode,
      name: customer.customerName,
      phone: customer.phone,
      gstNo: customer.gstNo,
      outstandingDue: totalDuePaise / 100,
      lastPayment: lastReceipt
        ? {
            amount: lastReceivedRupees,
            date: lastReceiptDate,
            method: lastReceipt.receiptMethod,
            number: lastReceipt.receiptNumber,
          }
        : null,
      summary: summaryLines.join("\n"),
    };
  }

  return {
    found: false,
    summary: `No vendor or customer found matching "${name}".`,
  };
}

/**
 * 6. Customer's Own Invoices lookup
 */
async function getCustomerOwnInvoices({ tenantId, customerId, customerName, invoiceNumber }) {
  const { tenantId: tId, models } = await getTenantModels(tenantId);
  const query = {
    tenantId: tId,
    isDeleted: NOT_DELETED,
    status: NOT_CANCELLED,
  };

  if (customerId && mongoose.isObjectIdOrHexString(customerId)) {
    query.customerId = new mongoose.Types.ObjectId(customerId);
  } else if (customerName) {
    query.customerName = new RegExp(escapeRegex(customerName), "i");
  }

  if (invoiceNumber) {
    query.invoiceNumber = new RegExp(escapeRegex(invoiceNumber.trim()), "i");
    const inv = await models.SalesInvoice.findOne(query).lean();
    if (!inv) {
      return { found: false, summary: `Invoice *#${invoiceNumber}* was not found on your account.` };
    }

    const total = (Number(inv.totalAmountPaise) || 0) / 100;
    const paid = (Number(inv.paidAmountPaise) || 0) / 100;
    const balance = Math.max(0, total - paid);
    const itemLines = (inv.items || [])
      .map((it) => {
        const rate = (Number(it.unitRatePaise) || 0) / 100;
        return `   • ${it.productName}: ${it.quantity} ${it.unit || "NOS"} @ ₹${rate.toLocaleString("en-IN")}`;
      })
      .slice(0, 8);

    const lines = [
      `📄 *Invoice #${inv.invoiceNumber}*`,
      `📅 Date: ${dateStr(inv.invoiceDate)}`,
      `📊 Payment Status: *${inv.paymentStatus || "UNPAID"}*`,
      ``,
      `Items:`,
      itemLines.join("\n") || "   • Goods / Services",
      ``,
      `💰 *Total Amount:* ${inr(total)}`,
      `✅ *Paid Amount:* ${inr(paid)}`,
      balance > 0 ? `⚠️ *Pending Balance:* ${inr(balance)}` : `🎉 *Fully Paid!*`,
    ];

    return { found: true, invoice: inv, summary: lines.join("\n") };
  }

  const invoices = await models.SalesInvoice.find(query)
    .select("invoiceNumber invoiceDate totalAmountPaise paidAmountPaise paymentStatus items")
    .sort({ invoiceDate: -1, createdAt: -1 })
    .limit(5)
    .lean();

  if (!invoices.length) {
    return { found: false, summary: "You don't have any sales invoices on record yet." };
  }

  const list = invoices.map((inv) => {
    const total = (Number(inv.totalAmountPaise) || 0) / 100;
    const paid = (Number(inv.paidAmountPaise) || 0) / 100;
    const bal = Math.max(0, total - paid);
    const statusIcon = inv.paymentStatus === "PAID" ? "✅" : bal > 0 ? "⏳" : "•";
    return `${statusIcon} *#${inv.invoiceNumber}* (${dateStr(inv.invoiceDate)}): ${inr(total)}${bal > 0 ? ` (Due: ${inr(bal)})` : " (Paid)"}`;
  });

  return {
    found: true,
    invoices,
    summary: `📄 *Recent Invoices:*\n\n${list.join("\n")}\n\n_Tip: Reply with "Invoice #<number>" to see itemized details._`,
  };
}

/**
 * 7. Customer's Own Payment Receipts lookup
 */
async function getCustomerOwnReceipts({ tenantId, customerId, customerName }) {
  const { tenantId: tId, models } = await getTenantModels(tenantId);
  const query = { tenantId: tId, isDeleted: NOT_DELETED };

  if (customerId && mongoose.isObjectIdOrHexString(customerId)) {
    query.customerId = new mongoose.Types.ObjectId(customerId);
  } else if (customerName) {
    query.customerName = new RegExp(escapeRegex(customerName), "i");
  }

  const receipts = await models.CustomerReceipt.find(query)
    .select("receiptNumber receiptDate amountPaise receiptMethod allocations notes")
    .sort({ receiptDate: -1, createdAt: -1 })
    .limit(5)
    .lean();

  if (!receipts.length) {
    return { found: false, summary: "No payment receipts found on your account." };
  }

  const list = receipts.map((rc) => {
    const amt = (Number(rc.amountPaise) || 0) / 100;
    return `• *Receipt #${rc.receiptNumber}* (${dateStr(rc.receiptDate)}): *${inr(amt)}* via ${rc.receiptMethod || "Bank/UPI"}`;
  });

  return { found: true, receipts, summary: `📥 *Recent Payment Receipts:*\n\n${list.join("\n")}` };
}

/**
 * 8. Supplier's Own Bills lookup
 */
async function getSupplierOwnBills({ tenantId, supplierId, supplierName }) {
  const { tenantId: tId, models } = await getTenantModels(tenantId);
  const query = { tenantId: tId, isDeleted: NOT_DELETED, status: NOT_CANCELLED };

  if (supplierId && mongoose.isObjectIdOrHexString(supplierId)) {
    query.supplierId = new mongoose.Types.ObjectId(supplierId);
  } else if (supplierName) {
    query.supplierName = new RegExp(escapeRegex(supplierName), "i");
  }

  const bills = await models.PurchaseBill.find(query)
    .select("billNumber billDate totalAmountPaise paidAmountPaise paymentStatus")
    .sort({ billDate: -1, createdAt: -1 })
    .limit(5)
    .lean();

  if (!bills.length) {
    return { found: false, summary: "No purchase bills recorded for your account." };
  }

  const list = bills.map((b) => {
    const total = (Number(b.totalAmountPaise) || 0) / 100;
    const paid = (Number(b.paidAmountPaise) || 0) / 100;
    const bal = Math.max(0, total - paid);
    return `• *Bill #${b.billNumber}* (${dateStr(b.billDate)}): ${inr(total)}${bal > 0 ? ` (Pending: ${inr(bal)})` : " (Settled)"}`;
  });

  return { found: true, bills, summary: `🏭 *Recent Purchase Bills:*\n\n${list.join("\n")}` };
}

/**
 * 9. Supplier's Own Payments lookup
 */
async function getSupplierOwnPayments({ tenantId, supplierId, supplierName }) {
  const { tenantId: tId, models } = await getTenantModels(tenantId);
  const query = { tenantId: tId, isDeleted: NOT_DELETED };

  if (supplierId && mongoose.isObjectIdOrHexString(supplierId)) {
    query.supplierId = new mongoose.Types.ObjectId(supplierId);
  } else if (supplierName) {
    query.supplierName = new RegExp(escapeRegex(supplierName), "i");
  }

  const payments = await models.SupplierPayment.find(query)
    .select("paymentNumber paymentDate amountPaise paymentMethod notes")
    .sort({ paymentDate: -1, createdAt: -1 })
    .limit(5)
    .lean();

  if (!payments.length) {
    return { found: false, summary: "No payments recorded to your account yet." };
  }

  const list = payments.map((p) => {
    const amt = (Number(p.amountPaise) || 0) / 100;
    return `• *Voucher #${p.paymentNumber}* (${dateStr(p.paymentDate)}): *${inr(amt)}* via ${p.paymentMethod || "Bank"}`;
  });

  return { found: true, payments, summary: `💸 *Recent Payments Made to You:*\n\n${list.join("\n")}` };
}

/**
 * 10. Official Company Bank & Payment Details
 */
async function getCompanyBankDetails({ tenantId }) {
  const { tenant, tenantId: tId, models } = await getTenantModels(tenantId);

  const activeBanks = await models.Bank.find({
    tenantId: tId,
    status: "ACTIVE",
    isDeleted: NOT_DELETED,
  }).lean();

  const primaryBank = activeBanks[0] || null;
  const tBank = tenant.bank || {};
  const upiId = tenant.upi || "";

  const bankName = primaryBank?.bankName || tBank.name || "Main Bank";
  const accName = primaryBank?.accountHolderName || primaryBank?.accountName || tenant.businessName;
  const accNo = primaryBank?.accountNumber || tBank.accountNo || "";
  const ifsc = primaryBank?.ifscCode || tBank.ifsc || "";
  const branch = primaryBank?.branchName || tBank.branch || "";

  const lines = [
    `🏦 *Official Bank & Payment Details*`,
    `🏢 *Business:* ${tenant.businessName}`,
    ``,
    accName ? `• *Account Name:* ${accName}` : null,
    bankName ? `• *Bank Name:* ${bankName}` : null,
    accNo ? `• *Account Number:* \`${accNo}\`` : null,
    ifsc ? `• *IFSC Code:* \`${ifsc}\`` : null,
    branch ? `• *Branch:* ${branch}` : null,
    upiId ? `• *UPI ID / VPA:* \`${upiId}\`` : null,
    ``,
    `💬 _Please reply with your payment screenshot or transaction reference once paid._`,
  ].filter(Boolean);

  return {
    found: true,
    bankDetails: { bankName, accName, accNo, ifsc, branch, upiId },
    summary: lines.join("\n"),
  };
}

/**
 * 11. Safe Product Catalog & Price Inquiry (Zero cost price leakage)
 */
async function getPublicProductCatalog({ tenantId, search }) {
  const { tenantId: tId, models } = await getTenantModels(tenantId);
  const query = {
    tenantId: tId,
    status: "ACTIVE",
    isDeleted: NOT_DELETED,
  };

  if (search) {
    const rx = new RegExp(escapeRegex(search.trim()), "i");
    query.$or = [{ name: rx }, { productCode: rx }, { category: rx }];
  }

  const products = await models.Product.find(query)
    .select("name productCode unit salePrice currentStock trackInventory")
    .limit(10)
    .lean();

  if (!products.length) {
    return {
      found: false,
      summary: search
        ? `Sorry, we couldn't find any products matching "${search}".`
        : `No active products available currently.`,
    };
  }

  const list = products.map((p) => {
    const price = Number(p.salePrice || 0);
    const inStock = p.trackInventory === false || (p.currentStock ?? 0) > 0;
    return `• *${p.name}* (${p.productCode}): ₹${price.toLocaleString("en-IN")} per ${p.unit || "NOS"} (${inStock ? "In Stock" : "Out of Stock"})`;
  });

  return { found: true, products, summary: `📦 *Available Products & Pricing:*\n\n${list.join("\n")}` };
}

/**
 * 12. Company Profile, Contact & Address Info
 */
async function getCompanyInfo({ tenantId }) {
  const tenant = await Tenant.findById(tenantId).lean();
  if (!tenant) return { found: false, summary: "Company info not found." };

  const lines = [
    `🏢 *${tenant.businessName}*`,
    tenant.tagline ? `_${tenant.tagline}_\n` : null,
    tenant.address ? `📍 *Address:* ${tenant.address}` : null,
    tenant.city ? `🏙️ *City:* ${tenant.city}${tenant.state ? ", " + tenant.state : ""} - ${tenant.pincode || ""}` : null,
    tenant.phone ? `📞 *Phone:* ${tenant.phone}` : null,
    tenant.email ? `✉️ *Email:* ${tenant.email}` : null,
    tenant.gstNo ? `🧾 *GSTIN:* ${tenant.gstNo}` : null,
  ].filter(Boolean);

  return { found: true, info: tenant, summary: lines.join("\n") };
}

/* ============================================================================
 * FULL ADMIN ERP ANALYTICS & QUERY TOOLS (for answering ANY ERP question)
 * ============================================================================ */

async function getSalesSummary({ tenantId, period = "today" }) {
  const { startOfDay, endOfDay, dateString } = getDayRange(period);
  const { tenant, tenantId: tId, models } = await getTenantModels(tenantId);

  const filter = {
    tenantId: tId,
    isDeleted: NOT_DELETED,
    status: NOT_CANCELLED,
    ...(period !== "all" ? { invoiceDate: { $gte: startOfDay, $lte: endOfDay } } : {}),
  };

  const invoices = await models.SalesInvoice.find(filter)
    .sort({ invoiceDate: -1, createdAt: -1 })
    .lean();

  let totalPaise = 0;
  let paidPaise = 0;
  let taxPaise = 0;
  const byCustomer = {};

  for (const inv of invoices) {
    const t = Number(inv.totalAmountPaise || 0);
    totalPaise += t;
    paidPaise += Number(inv.paidAmountPaise || 0);
    taxPaise += Number(inv.cgstAmountPaise || 0) + Number(inv.sgstAmountPaise || 0) + Number(inv.igstAmountPaise || 0);
    const cname = inv.customerName || "Walk-in";
    byCustomer[cname] = (byCustomer[cname] || 0) + t;
  }

  const pendingPaise = Math.max(0, totalPaise - paidPaise);
  const recentLines = invoices
    .slice(0, 6)
    .map(
      (i) =>
        `• *${i.invoiceNumber}* — ${i.customerName || "Customer"}: *${inr((i.totalAmountPaise || 0) / 100)}* (${i.paymentStatus || i.status})`,
    );

  const label = period === "all" ? "All Time" : dateString;
  const summary = [
    `🏢 *${tenant.businessName}*`,
    `🧾 *Sales Summary (${label})*`,
    ``,
    `• *Total Sales:* *${inr(totalPaise / 100)}* (${invoices.length} invoice${invoices.length === 1 ? "" : "s"})`,
    `• *Collected:* ${inr(paidPaise / 100)}`,
    `• *Pending / Credit:* ${inr(pendingPaise / 100)}`,
    taxPaise > 0 ? `• *GST Output:* ${inr(taxPaise / 100)}` : null,
    recentLines.length ? `\n*Recent Invoices:*\n${recentLines.join("\n")}` : "\n_No sales invoices recorded in this period._",
  ]
    .filter(Boolean)
    .join("\n");

  return {
    period: label,
    invoiceCount: invoices.length,
    totalSales: totalPaise / 100,
    collected: paidPaise / 100,
    pending: pendingPaise / 100,
    gstOutput: taxPaise / 100,
    topCustomers: Object.entries(byCustomer)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([name, val]) => ({ name, amount: val / 100 })),
    recentInvoices: invoices.slice(0, 10).map((i) => ({
      invoiceNumber: i.invoiceNumber,
      customerName: i.customerName,
      date: dateStr(i.invoiceDate),
      total: (i.totalAmountPaise || 0) / 100,
      status: i.status,
      paymentStatus: i.paymentStatus,
    })),
    summary,
  };
}

async function getPurchaseSummary({ tenantId, period = "month" }) {
  const { startOfDay, endOfDay, dateString } = getDayRange(period);
  const { tenant, tenantId: tId, models } = await getTenantModels(tenantId);

  const filter = {
    tenantId: tId,
    isDeleted: NOT_DELETED,
    status: NOT_CANCELLED,
    ...(period !== "all" ? { billDate: { $gte: startOfDay, $lte: endOfDay } } : {}),
  };

  const bills = await models.PurchaseBill.find(filter)
    .sort({ billDate: -1, createdAt: -1 })
    .lean();

  let totalPaise = 0;
  let paidPaise = 0;
  let itcPaise = 0;
  for (const b of bills) {
    totalPaise += Number(b.totalAmountPaise || 0);
    paidPaise += Number(b.paidAmountPaise || 0);
    itcPaise += Number(b.cgstAmountPaise || 0) + Number(b.sgstAmountPaise || 0) + Number(b.igstAmountPaise || 0);
  }

  const label = period === "all" ? "All Time" : dateString;
  const recentLines = bills
    .slice(0, 6)
    .map(
      (b) =>
        `• *${b.billNumber}* — ${b.supplierName || "Supplier"}: *${inr((b.totalAmountPaise || 0) / 100)}* (${b.paymentStatus || b.status})`,
    );

  const summary = [
    `🏢 *${tenant.businessName}*`,
    `🛒 *Purchase Summary (${label})*`,
    ``,
    `• *Total Purchases:* *${inr(totalPaise / 100)}* (${bills.length} bill${bills.length === 1 ? "" : "s"})`,
    `• *Paid:* ${inr(paidPaise / 100)}`,
    `• *Pending Payable:* ${inr(Math.max(0, totalPaise - paidPaise) / 100)}`,
    itcPaise > 0 ? `• *GST Input Tax:* ${inr(itcPaise / 100)}` : null,
    recentLines.length ? `\n*Recent Bills:*\n${recentLines.join("\n")}` : "\n_No purchase bills recorded in this period._",
  ]
    .filter(Boolean)
    .join("\n");

  return {
    period: label,
    billCount: bills.length,
    totalPurchases: totalPaise / 100,
    paid: paidPaise / 100,
    pending: Math.max(0, totalPaise - paidPaise) / 100,
    gstInput: itcPaise / 100,
    summary,
  };
}

async function getExpenseAndProfitSummary({ tenantId, period = "month" }) {
  const { startOfDay, endOfDay, dateString } = getDayRange(period);
  const { tenant, tenantId: tId, models } = await getTenantModels(tenantId);

  const dateFilter = (field) =>
    period === "all" ? {} : { [field]: { $gte: startOfDay, $lte: endOfDay } };

  const [salesRes, purchRes, expenses] = await Promise.all([
    models.SalesInvoice.aggregate([
      { $match: { tenantId: tId, isDeleted: NOT_DELETED, status: NOT_CANCELLED, ...dateFilter("invoiceDate") } },
      { $group: { _id: null, total: { $sum: "$totalAmountPaise" }, count: { $sum: 1 } } },
    ]),
    models.PurchaseBill.aggregate([
      { $match: { tenantId: tId, isDeleted: NOT_DELETED, status: NOT_CANCELLED, ...dateFilter("billDate") } },
      { $group: { _id: null, total: { $sum: "$totalAmountPaise" }, count: { $sum: 1 } } },
    ]),
    models.Expense.find({
      tenantId: tId,
      isDeleted: NOT_DELETED,
      status: { $nin: ["CANCELLED", "REJECTED"] },
      ...dateFilter("expenseDate"),
    })
      .sort({ expenseDate: -1 })
      .lean(),
  ]);

  const salesRupees = Number(salesRes[0]?.total || 0) / 100;
  const purchaseRupees = Number(purchRes[0]?.total || 0) / 100;
  const expenseRupees = expenses.reduce(
    (sum, e) => sum + Number(e.totalAmountPaise || e.totalPaise || 0) / 100,
    0,
  );
  const netProfit = Math.round((salesRupees - purchaseRupees - expenseRupees) * 100) / 100;
  const label = period === "all" ? "All Time" : dateString;

  const summary = [
    `🏢 *${tenant.businessName}*`,
    `📈 *Profit & Expense Overview (${label})*`,
    ``,
    `• *Sales:* ${inr(salesRupees)} (${salesRes[0]?.count || 0} invoices)`,
    `• *Purchases:* ${inr(purchaseRupees)} (${purchRes[0]?.count || 0} bills)`,
    `• *Expenses:* ${inr(expenseRupees)} (${expenses.length} vouchers)`,
    `• *Net Margin (Sales - Purchase - Expense):* *${inr(netProfit)}*`,
  ].join("\n");

  return {
    period: label,
    sales: salesRupees,
    purchases: purchaseRupees,
    expenses: expenseRupees,
    expenseCount: expenses.length,
    netProfit,
    recentExpenses: expenses.slice(0, 5).map((e) => ({
      expenseNumber: e.expenseNumber,
      payee: e.payeeName || e.supplierName || e.lines?.[0]?.description || "Expense",
      amount: (e.totalAmountPaise || 0) / 100,
      status: e.status,
      date: dateStr(e.expenseDate),
    })),
    summary,
  };
}

async function getGstSummary({ tenantId, period = "month" }) {
  const { startOfDay, endOfDay, dateString } = getDayRange(period);
  const { tenant, tenantId: tId, models } = await getTenantModels(tenantId);
  const df = (f) => (period === "all" ? {} : { [f]: { $gte: startOfDay, $lte: endOfDay } });

  const [outAgg, inAgg] = await Promise.all([
    models.SalesInvoice.aggregate([
      { $match: { tenantId: tId, isDeleted: NOT_DELETED, status: NOT_CANCELLED, ...df("invoiceDate") } },
      {
        $group: {
          _id: null,
          taxable: { $sum: "$taxableAmountPaise" },
          cgst: { $sum: "$cgstAmountPaise" },
          sgst: { $sum: "$sgstAmountPaise" },
          igst: { $sum: "$igstAmountPaise" },
        },
      },
    ]),
    models.PurchaseBill.aggregate([
      { $match: { tenantId: tId, isDeleted: NOT_DELETED, status: NOT_CANCELLED, ...df("billDate") } },
      {
        $group: {
          _id: null,
          taxable: { $sum: "$taxableAmountPaise" },
          cgst: { $sum: "$cgstAmountPaise" },
          sgst: { $sum: "$sgstAmountPaise" },
          igst: { $sum: "$igstAmountPaise" },
        },
      },
    ]),
  ]);

  const outTax = Math.round((((outAgg[0]?.cgst || 0) + (outAgg[0]?.sgst || 0) + (outAgg[0]?.igst || 0)) / 100) * 100) / 100;
  const inTax = Math.round((((inAgg[0]?.cgst || 0) + (inAgg[0]?.sgst || 0) + (inAgg[0]?.igst || 0)) / 100) * 100) / 100;
  const netGst = Math.round((outTax - inTax) * 100) / 100;
  const label = period === "all" ? "All Time" : dateString;

  const summary = [
    `🏢 *${tenant.businessName}*`,
    `🧾 *GST Summary (${label})*`,
    ``,
    `• *Outward Taxable Sales:* ${inr((outAgg[0]?.taxable || 0) / 100)}`,
    `• *Output GST Collected:* ${inr(outTax)} (CGST ${inr((outAgg[0]?.cgst || 0) / 100)}, SGST ${inr((outAgg[0]?.sgst || 0) / 100)}, IGST ${inr((outAgg[0]?.igst || 0) / 100)})`,
    `• *Input Tax Credit (Purchase Bills):* ${inr(inTax)}`,
    `• *Net GST (${netGst >= 0 ? "Payable" : "Credit Balance"}):* *${inr(Math.abs(netGst))}*`,
  ].join("\n");

  return { period: label, outputGst: outTax, inputGst: inTax, netGstPayable: netGst, summary };
}

async function getBankSummary({ tenantId }) {
  const { tenant, tenantId: tId, models } = await getTenantModels(tenantId);
  const [banks, cashBankLedgers] = await Promise.all([
    models.Bank.find({ tenantId: tId, isDeleted: NOT_DELETED, status: "ACTIVE" }).lean(),
    models.Ledger.find({
      tenantId: tId,
      isActive: true,
      type: { $in: ["CASH", "BANK"] },
    })
      .select("name code type openingBalance openingBalanceType currentBalancePaise")
      .lean(),
  ]);

  const lines = [`🏢 *${tenant.businessName}*`, `🏦 *Bank & Cash Accounts:*`, ``];
  for (const l of cashBankLedgers) {
    lines.push(`• *${l.name}* (${l.type} · ${l.code})`);
  }
  for (const b of banks) {
    lines.push(`• *${b.bankName}* — A/c ${b.accountNumber || "-"} (IFSC: ${b.ifscCode || "-"})`);
  }
  if (banks.length === 0 && cashBankLedgers.length === 0) {
    lines.push("_No active bank or cash accounts configured._");
  }

  return {
    banks: banks.map((b) => ({ name: b.bankName, accountNumber: b.accountNumber, ifsc: b.ifscCode })),
    ledgers: cashBankLedgers,
    summary: lines.join("\n"),
  };
}

async function getTopProducts({ tenantId, period = "month", limit = 8 }) {
  const { startOfDay, endOfDay, dateString } = getDayRange(period);
  const { tenant, tenantId: tId, models } = await getTenantModels(tenantId);

  const match = {
    tenantId: tId,
    isDeleted: NOT_DELETED,
    status: NOT_CANCELLED,
    ...(period !== "all" ? { invoiceDate: { $gte: startOfDay, $lte: endOfDay } } : {}),
  };

  const rows = await models.SalesInvoice.aggregate([
    { $match: match },
    { $unwind: "$items" },
    {
      $group: {
        _id: "$items.productName",
        qty: { $sum: "$items.quantity" },
        totalPaise: { $sum: "$items.totalAmountPaise" },
      },
    },
    { $sort: { totalPaise: -1 } },
    { $limit: limit },
  ]);

  const label = period === "all" ? "All Time" : dateString;
  const list = rows.map(
    (r, i) => `${i + 1}. *${r._id}* — Qty: ${r.qty} | Sales: *${inr((r.totalPaise || 0) / 100)}*`,
  );

  return {
    period: label,
    products: rows.map((r) => ({ name: r._id, qty: r.qty, sales: (r.totalPaise || 0) / 100 })),
    summary: `🏢 *${tenant.businessName}*\n🏆 *Top Selling Products (${label}):*\n\n${list.join("\n") || "_No product sales recorded._"}`,
  };
}

async function getDocumentLookup({ tenantId, ref, docType, limit = 8 }) {
  const { tenant, tenantId: tId, models } = await getTenantModels(tenantId);

  if (ref) {
    const upper = String(ref).trim().toUpperCase();
    let found = null;
    let label = "Document";

    if (/^SI/i.test(upper) || docType === "invoice") {
      found = await models.SalesInvoice.findOne({ tenantId: tId, invoiceNumber: upper, isDeleted: NOT_DELETED }).lean();
      label = "Sales Invoice";
    } else if (/^SQ/i.test(upper) || docType === "salesQuotation") {
      found = await models.SalesQuotation.findOne({ tenantId: tId, quotationNumber: upper, isDeleted: NOT_DELETED }).sort({ revision: -1 }).lean();
      label = "Sales Quotation";
    } else if (/^SO/i.test(upper) || docType === "salesOrder") {
      found = await models.SalesOrder.findOne({ tenantId: tId, orderNumber: upper, isDeleted: NOT_DELETED }).lean();
      label = "Sales Order";
    } else if (/^PO/i.test(upper) || docType === "purchaseOrder") {
      found = await models.PurchaseOrder.findOne({ tenantId: tId, orderNumber: upper, isDeleted: NOT_DELETED }).lean();
      label = "Purchase Order";
      if (found && found.supplierId && !found.supplierName) {
        const sup = await models.Supplier.findById(found.supplierId).select("supplierName supplierCode").lean();
        if (sup) found.supplierName = sup.supplierName;
      }
    } else if (/^PB/i.test(upper) || docType === "purchaseBill") {
      found = await models.PurchaseBill.findOne({ tenantId: tId, billNumber: upper, isDeleted: NOT_DELETED }).lean();
      label = "Purchase Bill";
    } else if (/^DN/i.test(upper) || docType === "delivery") {
      found = await models.DeliveryNote.findOne({ tenantId: tId, deliveryNoteNumber: upper, isDeleted: NOT_DELETED }).lean();
      label = "Delivery Note";
    } else if (/^CR/i.test(upper) || docType === "customerReceipt") {
      found = await models.CustomerReceipt.findOne({ tenantId: tId, receiptNumber: upper, isDeleted: NOT_DELETED }).lean();
      label = "Customer Receipt";
    } else if (/^SP/i.test(upper) || docType === "supplierPayment") {
      found = await models.SupplierPayment.findOne({ tenantId: tId, paymentNumber: upper, isDeleted: NOT_DELETED }).lean();
      label = "Supplier Payment";
    } else if (/^EXP/i.test(upper) || docType === "expense") {
      found = await models.Expense.findOne({ tenantId: tId, expenseNumber: upper, isDeleted: NOT_DELETED }).lean();
      label = "Expense";
    }

    if (!found) {
      return { found: false, summary: `❌ Document *${upper}* not found in *${tenant.businessName}*.` };
    }

    const total = Number(found.totalAmountPaise ?? found.amountPaise ?? 0) / 100;
    const party = found.customerName || found.supplierName || found.payeeName || "-";
    const dt = found.invoiceDate || found.quotationDate || found.orderDate || found.billDate || found.receiptDate || found.paymentDate || found.expenseDate || found.createdAt;
    const itemLines = (found.items || [])
      .slice(0, 6)
      .map((it) => `   • ${it.productName || it.name}: ${it.quantity} ${it.unit || "NOS"}`);

    return {
      found: true,
      document: found,
      summary: [
        `📄 *${label}: ${upper}*`,
        `• *Party:* ${party}`,
        `• *Date:* ${dateStr(dt)}`,
        `• *Status:* ${found.status || "-"}`,
        `• *Total:* *${inr(total)}*`,
        itemLines.length ? `\n*Items:*\n${itemLines.join("\n")}` : null,
      ]
        .filter(Boolean)
        .join("\n"),
    };
  }

  // List recent documents of requested type
  const kind = String(docType || "invoice").toLowerCase();
  const map = {
    po: ["PurchaseOrder", "orderNumber", "Purchase Orders", "orderDate"],
    purchaseorder: ["PurchaseOrder", "orderNumber", "Purchase Orders", "orderDate"],
    quotation: ["SalesQuotation", "quotationNumber", "Sales Quotations", "quotationDate"],
    salesquotation: ["SalesQuotation", "quotationNumber", "Sales Quotations", "quotationDate"],
    salesorder: ["SalesOrder", "orderNumber", "Sales Orders", "orderDate"],
    so: ["SalesOrder", "orderNumber", "Sales Orders", "orderDate"],
    purchasebill: ["PurchaseBill", "billNumber", "Purchase Bills", "billDate"],
    pb: ["PurchaseBill", "billNumber", "Purchase Bills", "billDate"],
    invoice: ["SalesInvoice", "invoiceNumber", "Sales Invoices", "invoiceDate"],
  };
  const [modelName, numField, heading, dtField] = map[kind] || map.invoice;
  const rows = await models[modelName]
    .find({ tenantId: tId, isDeleted: NOT_DELETED })
    .sort({ createdAt: -1 })
    .limit(limit)
    .lean();

  const lines = rows.map(
    (r) =>
      `• *${r[numField]}* (${dateStr(r[dtField] || r.createdAt)}) — ${r.customerName || r.supplierName || "-"}: *${inr((r.totalAmountPaise || 0) / 100)}* [${r.status}]`,
  );

  return {
    found: rows.length > 0,
    documents: rows,
    summary: `🏢 *${tenant.businessName}*\n📄 *Recent ${heading}:*\n\n${lines.join("\n") || "_No records found._"}`,
  };
}

/**
 * Full ERP Snapshot for general LLM question answering
 */
async function getComprehensiveErpSnapshot({ tenantId }) {
  const [
    todayCashflow,
    monthSales,
    monthPurchases,
    monthProfit,
    monthGst,
    custOut,
    supOut,
    lowStock,
    topProducts,
  ] = await Promise.all([
    calculateCashflow({ tenantId, date: "today" }).catch(() => null),
    getSalesSummary({ tenantId, period: "month" }).catch(() => null),
    getPurchaseSummary({ tenantId, period: "month" }).catch(() => null),
    getExpenseAndProfitSummary({ tenantId, period: "month" }).catch(() => null),
    getGstSummary({ tenantId, period: "month" }).catch(() => null),
    getCustomerOutstanding({ tenantId }).catch(() => null),
    getSupplierOutstanding({ tenantId }).catch(() => null),
    getLowStockItems({ tenantId }).catch(() => null),
    getTopProducts({ tenantId, period: "month", limit: 5 }).catch(() => null),
  ]);

  return {
    todayIst: getTodayIstYmd(),
    today: todayCashflow
      ? {
          sales: todayCashflow.sales,
          purchases: todayCashflow.purchases,
          inflow: todayCashflow.inflow,
          outflow: todayCashflow.outflow,
          netCashflow: todayCashflow.netCashflow,
        }
      : null,
    thisMonth: {
      salesTotal: monthSales?.totalSales || 0,
      salesInvoices: monthSales?.invoiceCount || 0,
      recentInvoices: monthSales?.recentInvoices?.slice(0, 5) || [],
      purchasesTotal: monthPurchases?.totalPurchases || 0,
      purchaseBills: monthPurchases?.billCount || 0,
      expensesTotal: monthProfit?.expenses || 0,
      netProfit: monthProfit?.netProfit || 0,
      gst: monthGst
        ? { output: monthGst.outputGst, input: monthGst.inputGst, netPayable: monthGst.netGstPayable }
        : null,
    },
    receivables: {
      total: custOut?.totalReceivable || 0,
      topCustomers: (custOut?.topCustomers || []).slice(0, 5),
    },
    payables: {
      total: supOut?.totalPayable || 0,
      topSuppliers: (supOut?.topSuppliers || []).slice(0, 5),
    },
    lowStock: (lowStock?.items || []).slice(0, 8),
    topProducts: topProducts?.products || [],
  };
}

module.exports = {
  getCustomerOutstanding,
  getCustomerOwnInvoices,
  getCustomerOwnReceipts,
  getSupplierOutstanding,
  getSupplierOwnBills,
  getSupplierOwnPayments,
  getCompanyBankDetails,
  getPublicProductCatalog,
  getCompanyInfo,
  getLowStockItems,
  getProductStock,
  getPartyDetails,
  calculateCashflow,
  getSalesSummary,
  getPurchaseSummary,
  getExpenseAndProfitSummary,
  getGstSummary,
  getBankSummary,
  getTopProducts,
  getDocumentLookup,
  getComprehensiveErpSnapshot,
  getTenantModels,
};
