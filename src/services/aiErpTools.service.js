const mongoose = require("mongoose");
const SalesInvoice = require("../modules/sales-invoices/salesInvoice.model");
const PurchaseBill = require("../modules/purchase-bills/purchaseBill.model");
const Product = require("../modules/products/product.model");
const Customer = require("../modules/customers/customer.model");
const Supplier = require("../modules/suppliers/supplier.model");
const SupplierPayment = require("../modules/supplier-payments/supplierPayment.model");
const CustomerReceipt = require("../modules/customer-receipts/customerReceipt.model");
const Tenant = require("../models/Tenant");
const Bank = require("../modules/banks/bank.model");
const { calculateCashflow } = require("./aiCashflow.service");

function escapeRegex(str) {
  return String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 1. Customer Outstanding Balance (Supports single customer or admin overview)
 */
async function getCustomerOutstanding({ tenantId, customerName, customerId }) {
  const baseMatch = {
    tenantId: new mongoose.Types.ObjectId(tenantId),
    paymentStatus: { $ne: "PAID" },
    status: { $ne: "cancelled" },
  };

  if (customerId && mongoose.isObjectIdOrHexString(customerId)) {
    baseMatch.customerId = new mongoose.Types.ObjectId(customerId);
  } else if (customerName) {
    baseMatch.customerName = new RegExp(escapeRegex(customerName), "i");
  }

  const invoices = await SalesInvoice.find(baseMatch)
    .select("invoiceNumber customerName customerCode invoiceDate totalAmountPaise paidAmountPaise paymentStatus")
    .sort({ invoiceDate: -1 })
    .lean();

  if ((customerId || customerName) && invoices.length > 0) {
    let totalOutstandingPaise = 0;
    const unpaidList = [];

    for (const inv of invoices) {
      const balance = Number(inv.totalAmountPaise || 0) - Number(inv.paidAmountPaise || 0);
      if (balance > 0) {
        totalOutstandingPaise += balance;
        unpaidList.push({
          invoiceNumber: inv.invoiceNumber,
          date: inv.invoiceDate ? new Date(inv.invoiceDate).toISOString().slice(0, 10) : "-",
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
      summary: `👤 *${matchedCustomerName}*\n💰 Total Pending: *₹${totalRupees.toLocaleString("en-IN")}*\n📄 Unpaid Invoices: *${unpaidList.length}*`,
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

  // General aggregation (Only for ADMIN users!)
  const grouped = await SalesInvoice.aggregate([
    { $match: baseMatch },
    {
      $project: {
        customerName: 1,
        balancePaise: { $subtract: ["$totalAmountPaise", { $ifNull: ["$paidAmountPaise", 0] }] },
      },
    },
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
    summary: `Total Outstanding Receivables from Customers: *₹${(grandTotalDuePaise / 100).toLocaleString("en-IN")}* across ${topDebtors.length} key customers.`,
  };
}

/**
 * 2. Supplier Outstanding Balance (Payables)
 */
async function getSupplierOutstanding({ tenantId, supplierName }) {
  const baseMatch = {
    tenantId: new mongoose.Types.ObjectId(tenantId),
    paymentStatus: { $nin: ["PAID", "SETTLED"] },
    status: { $ne: "cancelled" },
  };

  if (supplierName) {
    baseMatch.supplierName = new RegExp(escapeRegex(supplierName), "i");
  }

  const bills = await PurchaseBill.find(baseMatch)
    .select("billNumber supplierName supplierCode billDate totalAmountPaise paidAmountPaise paymentStatus")
    .sort({ billDate: -1 })
    .lean();

  if (supplierName && bills.length > 0) {
    let totalDuePaise = 0;
    const unpaidList = [];

    for (const b of bills) {
      const balance = Number(b.totalAmountPaise || 0) - Number(b.paidAmountPaise || 0);
      if (balance > 0) {
        totalDuePaise += balance;
        unpaidList.push({
          billNumber: b.billNumber,
          date: b.billDate ? new Date(b.billDate).toISOString().slice(0, 10) : "-",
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
      summary: `You owe Supplier *${matchedSupplierName}* a total of *₹${totalRupees.toLocaleString("en-IN")}* across ${unpaidList.length} bill(s).`,
    };
  }

  const grouped = await PurchaseBill.aggregate([
    { $match: baseMatch },
    {
      $project: {
        supplierName: 1,
        balancePaise: { $subtract: ["$totalAmountPaise", { $ifNull: ["$paidAmountPaise", 0] }] },
      },
    },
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
    summary: `Total Outstanding Payables to Suppliers: *₹${(grandTotalDuePaise / 100).toLocaleString("en-IN")}*.`,
  };
}

/**
 * 3. Low Stock Alerts
 */
async function getLowStockItems({ tenantId }) {
  const products = await Product.find({
    tenantId: new mongoose.Types.ObjectId(tenantId),
    trackInventory: true,
    $expr: {
      $lte: ["$currentStock", { $ifNull: ["$reorderLevel", 5] }],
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
 * 4. Specific Product Stock Check
 */
async function getProductStock({ tenantId, productName }) {
  if (!productName) return { found: false, message: "Please specify a product name." };

  const products = await Product.find({
    tenantId: new mongoose.Types.ObjectId(tenantId),
    name: new RegExp(escapeRegex(productName), "i"),
  })
    .select("name productCode currentStock reorderLevel unit salePrice purchasePrice")
    .limit(5)
    .lean();

  if (!products || products.length === 0) {
    return { found: false, summary: `No product found matching "${productName}".` };
  }

  const items = products.map((p) => ({
    name: p.name,
    stock: p.currentStock || 0,
    unit: p.unit || "NOS",
    price: p.salePrice || 0,
  }));

  return {
    found: true,
    items,
    summary: items
      .map((i) => `📦 *${i.name}*: Current Stock = *${i.stock} ${i.unit}* (Price: ₹${i.price})`)
      .join("\n"),
  };
}

/**
 * 5. Vendor / Customer Complete Information & Last Paid Amount
 */
async function getPartyDetails({ tenantId, name }) {
  if (!name) return { found: false, summary: "Please specify a customer or vendor name." };

  const tenantObjectId = new mongoose.Types.ObjectId(tenantId);
  const regex = new RegExp(escapeRegex(name.trim()), "i");

  // 1. Check Supplier (Vendor) first
  const supplier = await Supplier.findOne({
    tenantId: tenantObjectId,
    supplierName: regex,
  }).lean();

  if (supplier) {
    const lastPayment = await SupplierPayment.findOne({
      tenantId: tenantObjectId,
      $or: [{ supplierId: supplier._id }, { supplierName: regex }],
    })
      .sort({ paymentDate: -1, createdAt: -1 })
      .lean();

    const unpaidBills = await PurchaseBill.find({
      tenantId: tenantObjectId,
      $or: [{ supplierId: supplier._id }, { supplierName: regex }],
      paymentStatus: { $nin: ["PAID", "SETTLED"] },
      status: { $ne: "cancelled" },
    }).lean();

    let totalDuePaise = 0;
    for (const b of unpaidBills) {
      totalDuePaise += Number(b.totalAmountPaise || 0) - Number(b.paidAmountPaise || 0);
    }

    const lastPaidRupees = lastPayment ? Number(lastPayment.amountPaise || 0) / 100 : 0;
    const lastPaidDate = lastPayment?.paymentDate
      ? new Date(lastPayment.paymentDate).toISOString().slice(0, 10)
      : null;

    const summaryLines = [
      `🏭 *Vendor / Supplier Profile: ${supplier.supplierName}*`,
      supplier.contactPerson ? `• *Contact:* ${supplier.contactPerson}` : null,
      supplier.phone ? `• *Phone:* ${supplier.phone}` : null,
      supplier.email ? `• *Email:* ${supplier.email}` : null,
      supplier.gstNo ? `• *GSTIN:* ${supplier.gstNo}` : null,
      supplier.city ? `• *Location:* ${supplier.city}${supplier.state ? ", " + supplier.state : ""}` : null,
      ``,
      `💰 *Total Amount We Owe:* ₹${(totalDuePaise / 100).toLocaleString("en-IN")}`,
      lastPayment
        ? `💸 *Last Paid Amount:* ₹${lastPaidRupees.toLocaleString("en-IN")} on ${lastPaidDate} (via ${lastPayment.paymentMethod || "Bank"})`
        : `💸 *Last Paid Amount:* No previous payment recorded.`,
      `📄 *Pending Bills:* ${unpaidBills.length}`,
    ].filter(Boolean);

    return {
      found: true,
      type: "SUPPLIER",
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

  // 2. Check Customer
  const customer = await Customer.findOne({
    tenantId: tenantObjectId,
    customerName: regex,
  }).lean();

  if (customer) {
    const lastReceipt = await CustomerReceipt.findOne({
      tenantId: tenantObjectId,
      $or: [{ customerId: customer._id }, { customerName: regex }],
    })
      .sort({ receiptDate: -1, createdAt: -1 })
      .lean();

    const unpaidInvoices = await SalesInvoice.find({
      tenantId: tenantObjectId,
      $or: [{ customerId: customer._id }, { customerName: regex }],
      paymentStatus: { $ne: "PAID" },
      status: { $ne: "cancelled" },
    }).lean();

    let totalDuePaise = 0;
    for (const inv of unpaidInvoices) {
      totalDuePaise += Number(inv.totalAmountPaise || 0) - Number(inv.paidAmountPaise || 0);
    }

    const lastReceivedRupees = lastReceipt ? Number(lastReceipt.amountPaise || 0) / 100 : 0;
    const lastReceiptDate = lastReceipt?.receiptDate
      ? new Date(lastReceipt.receiptDate).toISOString().slice(0, 10)
      : null;

    const summaryLines = [
      `👤 *Customer Profile: ${customer.customerName}*`,
      customer.contactPerson ? `• *Contact:* ${customer.contactPerson}` : null,
      customer.phone ? `• *Phone:* ${customer.phone}` : null,
      customer.email ? `• *Email:* ${customer.email}` : null,
      customer.gstNo ? `• *GSTIN:* ${customer.gstNo}` : null,
      customer.city ? `• *Location:* ${customer.city}${customer.state ? ", " + customer.state : ""}` : null,
      ``,
      `💰 *Total Outstanding Balance:* ₹${(totalDuePaise / 100).toLocaleString("en-IN")}`,
      lastReceipt
        ? `📥 *Last Paid by Customer:* ₹${lastReceivedRupees.toLocaleString("en-IN")} on ${lastReceiptDate} (via ${lastReceipt.receiptMethod || "Bank"})`
        : `📥 *Last Paid by Customer:* No previous receipt recorded.`,
      `📄 *Unpaid Invoices:* ${unpaidInvoices.length}`,
    ].filter(Boolean);

    return {
      found: true,
      type: "CUSTOMER",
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
 * 6. Customer's Own Invoices lookup (Specific invoice or recent list)
 */
async function getCustomerOwnInvoices({ tenantId, customerId, customerName, invoiceNumber }) {
  const query = {
    tenantId: new mongoose.Types.ObjectId(tenantId),
    status: { $ne: "cancelled" },
  };

  if (customerId && mongoose.isObjectIdOrHexString(customerId)) {
    query.customerId = new mongoose.Types.ObjectId(customerId);
  } else if (customerName) {
    query.customerName = new RegExp(escapeRegex(customerName), "i");
  }

  if (invoiceNumber) {
    query.invoiceNumber = new RegExp(escapeRegex(invoiceNumber.trim()), "i");
    const inv = await SalesInvoice.findOne(query).lean();
    if (!inv) {
      return {
        found: false,
        summary: `Invoice *#${invoiceNumber}* was not found on your account.`,
      };
    }

    const total = (Number(inv.totalAmountPaise) || 0) / 100;
    const paid = (Number(inv.paidAmountPaise) || 0) / 100;
    const balance = Math.max(0, total - paid);
    const dateStr = inv.invoiceDate ? new Date(inv.invoiceDate).toISOString().slice(0, 10) : "-";

    const itemLines = (inv.items || [])
      .map((it) => {
        const rate = (Number(it.unitRatePaise) || 0) / 100;
        return `   • ${it.productName}: ${it.quantity} ${it.unit || "NOS"} @ ₹${rate.toLocaleString("en-IN")}`;
      })
      .slice(0, 8);

    const lines = [
      `📄 *Invoice #${inv.invoiceNumber}*`,
      `📅 Date: ${dateStr}`,
      `📊 Payment Status: *${inv.paymentStatus || "UNPAID"}*`,
      ``,
      `Items:`,
      itemLines.join("\n") || "   • Goods / Services",
      ``,
      `💰 *Total Amount:* ₹${total.toLocaleString("en-IN")}`,
      `✅ *Paid Amount:* ₹${paid.toLocaleString("en-IN")}`,
      balance > 0 ? `⚠️ *Pending Balance:* ₹${balance.toLocaleString("en-IN")}` : `🎉 *Fully Paid!*`,
    ];

    return {
      found: true,
      invoice: inv,
      summary: lines.join("\n"),
    };
  }

  // Fetch recent invoices
  const invoices = await SalesInvoice.find(query)
    .select("invoiceNumber invoiceDate totalAmountPaise paidAmountPaise paymentStatus items")
    .sort({ invoiceDate: -1, createdAt: -1 })
    .limit(5)
    .lean();

  if (!invoices || invoices.length === 0) {
    return {
      found: false,
      summary: "You don't have any sales invoices on record yet.",
    };
  }

  const list = invoices.map((inv) => {
    const total = (Number(inv.totalAmountPaise) || 0) / 100;
    const paid = (Number(inv.paidAmountPaise) || 0) / 100;
    const bal = Math.max(0, total - paid);
    const d = inv.invoiceDate ? new Date(inv.invoiceDate).toISOString().slice(0, 10) : "-";
    const statusIcon = inv.paymentStatus === "PAID" ? "✅" : bal > 0 ? "⏳" : "•";
    return `${statusIcon} *#${inv.invoiceNumber}* (${d}): ₹${total.toLocaleString("en-IN")}${bal > 0 ? ` (Due: ₹${bal.toLocaleString("en-IN")})` : " (Paid)"}`;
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
  const query = {
    tenantId: new mongoose.Types.ObjectId(tenantId),
  };

  if (customerId && mongoose.isObjectIdOrHexString(customerId)) {
    query.customerId = new mongoose.Types.ObjectId(customerId);
  } else if (customerName) {
    query.customerName = new RegExp(escapeRegex(customerName), "i");
  }

  const receipts = await CustomerReceipt.find(query)
    .select("receiptNumber receiptDate amountPaise receiptMethod allocations notes")
    .sort({ receiptDate: -1, createdAt: -1 })
    .limit(5)
    .lean();

  if (!receipts || receipts.length === 0) {
    return {
      found: false,
      summary: "No payment receipts found on your account.",
    };
  }

  const list = receipts.map((rc) => {
    const amt = (Number(rc.amountPaise) || 0) / 100;
    const d = rc.receiptDate ? new Date(rc.receiptDate).toISOString().slice(0, 10) : "-";
    const mode = rc.receiptMethod || "Bank/UPI";
    return `• *Receipt #${rc.receiptNumber}* (${d}): *₹${amt.toLocaleString("en-IN")}* via ${mode}`;
  });

  return {
    found: true,
    receipts,
    summary: `📥 *Recent Payment Receipts:*\n\n${list.join("\n")}`,
  };
}

/**
 * 8. Supplier's Own Bills lookup
 */
async function getSupplierOwnBills({ tenantId, supplierId, supplierName }) {
  const query = {
    tenantId: new mongoose.Types.ObjectId(tenantId),
    status: { $ne: "cancelled" },
  };

  if (supplierId && mongoose.isObjectIdOrHexString(supplierId)) {
    query.supplierId = new mongoose.Types.ObjectId(supplierId);
  } else if (supplierName) {
    query.supplierName = new RegExp(escapeRegex(supplierName), "i");
  }

  const bills = await PurchaseBill.find(query)
    .select("billNumber billDate totalAmountPaise paidAmountPaise paymentStatus")
    .sort({ billDate: -1, createdAt: -1 })
    .limit(5)
    .lean();

  if (!bills || bills.length === 0) {
    return {
      found: false,
      summary: "No purchase bills recorded for your account.",
    };
  }

  const list = bills.map((b) => {
    const total = (Number(b.totalAmountPaise) || 0) / 100;
    const paid = (Number(b.paidAmountPaise) || 0) / 100;
    const bal = Math.max(0, total - paid);
    const d = b.billDate ? new Date(b.billDate).toISOString().slice(0, 10) : "-";
    return `• *Bill #${b.billNumber}* (${d}): ₹${total.toLocaleString("en-IN")}${bal > 0 ? ` (Pending: ₹${bal.toLocaleString("en-IN")})` : " (Settled)"}`;
  });

  return {
    found: true,
    bills,
    summary: `🏭 *Recent Purchase Bills:*\n\n${list.join("\n")}`,
  };
}

/**
 * 9. Supplier's Own Payments lookup
 */
async function getSupplierOwnPayments({ tenantId, supplierId, supplierName }) {
  const query = {
    tenantId: new mongoose.Types.ObjectId(tenantId),
  };

  if (supplierId && mongoose.isObjectIdOrHexString(supplierId)) {
    query.supplierId = new mongoose.Types.ObjectId(supplierId);
  } else if (supplierName) {
    query.supplierName = new RegExp(escapeRegex(supplierName), "i");
  }

  const payments = await SupplierPayment.find(query)
    .select("paymentNumber paymentDate amountPaise paymentMethod notes")
    .sort({ paymentDate: -1, createdAt: -1 })
    .limit(5)
    .lean();

  if (!payments || payments.length === 0) {
    return {
      found: false,
      summary: "No payments recorded to your account yet.",
    };
  }

  const list = payments.map((p) => {
    const amt = (Number(p.amountPaise) || 0) / 100;
    const d = p.paymentDate ? new Date(p.paymentDate).toISOString().slice(0, 10) : "-";
    const mode = p.paymentMethod || "Bank";
    return `• *Voucher #${p.paymentNumber}* (${d}): *₹${amt.toLocaleString("en-IN")}* via ${mode}`;
  });

  return {
    found: true,
    payments,
    summary: `💸 *Recent Payments Made to You:*\n\n${list.join("\n")}`,
  };
}

/**
 * 10. Official Company Bank & Payment Details for Payments
 */
async function getCompanyBankDetails({ tenantId }) {
  const tenant = await Tenant.findById(tenantId).lean();
  if (!tenant) {
    return { found: false, summary: "Bank details are not configured yet." };
  }

  const activeBanks = await Bank.find({
    tenantId: new mongoose.Types.ObjectId(tenantId),
    status: "ACTIVE",
    isDeleted: false,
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
    `💬 _Please reply with your payment screenshot or transaction reference number once transfer is complete!_`,
  ].filter(Boolean);

  return {
    found: true,
    bankDetails: { bankName, accName, accNo, ifsc, branch, upiId },
    summary: lines.join("\n"),
  };
}

/**
 * 11. Safe Product Catalog & Price Inquiry (Zero leakage of cost/purchase price)
 */
async function getPublicProductCatalog({ tenantId, search }) {
  const query = {
    tenantId: new mongoose.Types.ObjectId(tenantId),
    status: "ACTIVE",
    isDeleted: { $ne: true },
  };

  if (search) {
    const rx = new RegExp(escapeRegex(search.trim()), "i");
    query.$or = [{ name: rx }, { productCode: rx }, { category: rx }];
  }

  const products = await Product.find(query)
    .select("name productCode unit salePrice currentStock trackInventory")
    .limit(8)
    .lean();

  if (!products || products.length === 0) {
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
    const stockStatus = inStock ? "In Stock" : "Limited Stock";
    return `• *${p.name}*: ₹${price.toLocaleString("en-IN")} per ${p.unit || "NOS"} (${stockStatus})`;
  });

  return {
    found: true,
    products,
    summary: `📦 *Available Products & Pricing:*\n\n${list.join("\n")}`,
  };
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

  return {
    found: true,
    info: tenant,
    summary: lines.join("\n"),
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
};
