const crypto = require("crypto");
const mongoose = require("mongoose");
const Tenant = require("../models/Tenant");
const User = require("../models/User");
const { getTodayIstYmd, resolveTenantAndModels } = require("./aiCashflow.service");
const { queueDocumentShare } = require("./documents/documentShare.service");
const { buildViewUrl } = require("./documents/documentHelpers");

const purchaseOrderService = require("../modules/purchase-orders/purchaseOrder.service");
const salesQuotationService = require("../modules/sales-quotations/salesQuotation.service");
const salesOrderService = require("../modules/sales-orders/salesOrder.service");
const salesInvoiceService = require("../modules/sales-invoices/salesInvoice.service");
const purchaseBillService = require("../modules/purchase-bills/purchaseBill.service");
const customerReceiptService = require("../modules/customer-receipts/customerReceipt.service");
const supplierPaymentService = require("../modules/supplier-payments/supplierPayment.service");
const expenseService = require("../modules/accounting/Expenses/expense.service");
const customerService = require("../modules/customers/customer.service");
const supplierService = require("../modules/suppliers/supplier.service");
const productService = require("../modules/products/product.service");

const VALID_GST = [0, 3, 5, 12, 18, 28];
const inr = (rupees) => `₹${Number(rupees || 0).toLocaleString("en-IN")}`;
const escapeRegex = (s) => String(s || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function nearestGstRate(rate) {
  const n = Number(rate || 0);
  if (VALID_GST.includes(n)) return n;
  return VALID_GST.reduce((best, cur) =>
    Math.abs(cur - n) < Math.abs(best - n) ? cur : best,
  0);
}

async function resolveActorUserId({ tenant, userId }) {
  if (userId && mongoose.isObjectIdOrHexString(userId)) return userId;
  const admin = await User.findOne({
    $or: [{ tenantId: tenant._id }, { primaryTenantId: tenant._id }],
    isActive: { $ne: false },
    isDeleted: { $ne: true },
  })
    .select("_id")
    .lean();
  if (admin?._id) return admin._id;
  if (tenant.createdBy) return tenant.createdBy;
  return new mongoose.Types.ObjectId();
}

function scoreMatch(query, code, name, contactPerson) {
  const q = String(query || "").trim().toLowerCase();
  const c = String(code || "").trim().toLowerCase();
  const n = String(name || "").trim().toLowerCase();
  const cp = String(contactPerson || "").trim().toLowerCase();
  if (!q) return 0;
  if (c && c === q) return 100;
  if (n && n === q) return 95;
  if (n && n.startsWith(q)) return 85;
  if (c && c.startsWith(q)) return 80;
  if (n && n.includes(q)) return 70;
  if (cp && cp.includes(q)) return 60;
  return 0;
}

async function findSupplier(models, tenantId, query) {
  const q = String(query || "").trim();
  if (!q) return { supplier: null, candidates: [] };
  const rx = new RegExp(escapeRegex(q), "i");
  const list = await models.Supplier.find({
    tenantId,
    isDeleted: { $ne: true },
    status: "Active",
    $or: [
      { supplierCode: rx },
      { supplierName: rx },
      { contactPerson: rx },
      { phone: rx },
    ],
  })
    .limit(10)
    .lean();

  if (!list.length) return { supplier: null, candidates: [] };
  const scored = list
    .map((s) => ({
      s,
      score: scoreMatch(q, s.supplierCode, s.supplierName, s.contactPerson),
    }))
    .sort((a, b) => b.score - a.score);

  return { supplier: scored[0].s, candidates: scored.map((x) => x.s) };
}

async function findCustomer(models, tenantId, query) {
  const q = String(query || "").trim();
  if (!q) return { customer: null, candidates: [] };
  const rx = new RegExp(escapeRegex(q), "i");
  const list = await models.Customer.find({
    tenantId,
    isDeleted: { $ne: true },
    status: "Active",
    $or: [
      { customerCode: rx },
      { customerName: rx },
      { contactPerson: rx },
      { phone: rx },
    ],
  })
    .limit(10)
    .lean();

  if (!list.length) return { customer: null, candidates: [] };
  const scored = list
    .map((c) => ({
      c,
      score: scoreMatch(q, c.customerCode, c.customerName, c.contactPerson),
    }))
    .sort((a, b) => b.score - a.score);

  return { customer: scored[0].c, candidates: scored.map((x) => x.c) };
}

async function findProduct(models, tenantId, query) {
  const q = String(query || "").trim();
  if (!q) return null;

  // 1. Exact productCode / barcode match first
  const exactCode = await models.Product.findOne({
    tenantId,
    isDeleted: { $ne: true },
    status: "ACTIVE",
    productCode: q.toUpperCase(),
  }).lean();
  if (exactCode) return exactCode;

  if (models.ProductBarcode) {
    const bc = await models.ProductBarcode.findOne({
      tenantId,
      barcode: q,
    }).lean();
    if (bc?.productId) {
      const p = await models.Product.findOne({
        _id: bc.productId,
        tenantId,
        isDeleted: { $ne: true },
        status: "ACTIVE",
      }).lean();
      if (p) return p;
    }
  }

  // 2. Regex match across productCode, name
  const rx = new RegExp(escapeRegex(q), "i");
  const list = await models.Product.find({
    tenantId,
    isDeleted: { $ne: true },
    status: "ACTIVE",
    $or: [{ productCode: rx }, { name: rx }],
  })
    .limit(10)
    .lean();

  if (!list.length) return null;
  list.sort(
    (a, b) =>
      scoreMatch(q, b.productCode, b.name) - scoreMatch(q, a.productCode, a.name),
  );
  return list[0];
}

function resolveTaxMode(tenant, party, items) {
  if (items.every((it) => Number(it.gstRate || 0) === 0)) {
    return "NONE";
  }
  const tState = String(tenant?.state || "").trim().toLowerCase();
  const pState = String(party?.state || "").trim().toLowerCase();
  if (tState && pState && tState !== pState) {
    return "INTER_STATE";
  }
  return "INTRA_STATE";
}

async function resolveResolvedItems({ models, tenantId, itemsInput, priceSide = "purchase" }) {
  const resolved = [];
  for (const raw of itemsInput) {
    const productQuery = raw.productQuery || raw.productCode || raw.name || "";
    const prod = await findProduct(models, tenantId, productQuery);
    if (!prod) {
      const sample = await models.Product.find({ tenantId, isDeleted: { $ne: true }, status: "ACTIVE" })
        .limit(5)
        .select("productCode name")
        .lean();
      const hint = sample.length
        ? `\nAvailable items: ${sample.map((p) => `${p.productCode} (${p.name})`).join(", ")}`
        : "";
      throw new Error(`Product "${productQuery}" not found.${hint}`);
    }

    const qty = Number(raw.quantity) > 0 ? Number(raw.quantity) : 1;
    const defaultRate =
      priceSide === "purchase"
        ? Number(prod.purchasePrice || prod.salePrice || 0)
        : Number(prod.salePrice || prod.purchasePrice || 0);
    const rate =
      raw.rate !== undefined && raw.rate !== null && Number.isFinite(Number(raw.rate))
        ? Math.max(0, Number(raw.rate))
        : defaultRate;
    const gstRate = nearestGstRate(
      raw.gstRate !== undefined && raw.gstRate !== null ? raw.gstRate : prod.gstRate ?? 0,
    );
    const discountPercent = Number(raw.discountPercent || 0);

    resolved.push({
      product: prod,
      quantity: Math.round(qty * 1000) / 1000,
      rate: Math.round(rate * 100) / 100,
      unitRatePaise: Math.round(rate * 100),
      discountPercent: Math.min(100, Math.max(0, discountPercent)),
      gstRate,
    });
  }
  return resolved;
}

/* ============================================================================
 * ACTION HANDLERS (CALLED BY PARSER & LLM TOOLS)
 * ============================================================================ */

async function createPurchaseOrderAction({ tenantId, userId, supplierQuery, items, notes }) {
  const { tenant, tenantId: tId, models } = await resolveTenantAndModels(tenantId);
  const actorId = await resolveActorUserId({ tenant, userId });

  const { supplier } = await findSupplier(models, tId, supplierQuery);
  if (!supplier) {
    const sample = await models.Supplier.find({ tenantId: tId, isDeleted: { $ne: true }, status: "Active" })
      .limit(6)
      .select("supplierCode supplierName")
      .lean();
    const avail = sample.length
      ? `\nAvailable suppliers: ${sample.map((s) => `${s.supplierName} (${s.supplierCode})`).join(", ")}`
      : "";
    return {
      success: false,
      message: `❌ Supplier matching *"${supplierQuery}"* was not found in *${tenant.businessName}*.${avail}\n\n_Reply *"create supplier ${supplierQuery} phone 9876543210"* to add them._`,
    };
  }

  let resolvedItems;
  try {
    resolvedItems = await resolveResolvedItems({ models, tenantId: tId, itemsInput: items, priceSide: "purchase" });
  } catch (err) {
    return { success: false, message: `❌ ${err.message}` };
  }

  const taxMode = resolveTaxMode(tenant, supplier, resolvedItems);
  const today = getTodayIstYmd();

  const po = await purchaseOrderService.createOrder({
    tenant,
    userId: actorId,
    ipAddress: "whatsapp-ai",
    payload: {
      creationMode: "DIRECT",
      orderDate: today,
      supplierId: String(supplier._id),
      taxMode,
      paymentTerms: supplier.paymentTerms || "Due on Receipt",
      notes: notes || "Created via WhatsApp AI",
      items: resolvedItems.map((it) => ({
        productId: String(it.product._id),
        quantity: it.quantity,
        unitRatePaise: it.unitRatePaise,
        discountPercent: it.discountPercent,
        gstRate: taxMode === "NONE" ? 0 : it.gstRate,
      })),
    },
  });

  if (po?.orderNumber) {
    queueDocumentShare({
      tenant,
      userId: actorId,
      docType: "purchaseOrder",
      ref: po.orderNumber,
      isAuto: true,
    });
  }

  const viewUrl = buildViewUrl({ tenantId: tId, docType: "purchaseOrder", ref: po.orderNumber });
  const itemLines = resolvedItems
    .map(
      (it) =>
        `   • *${it.product.productCode}* ${it.product.name}: ${it.quantity} ${it.product.unit} × ${inr(it.rate)} (${it.gstRate}% GST)`,
    )
    .join("\n");

  return {
    success: true,
    data: po,
    message: [
      `✅ *Purchase Order Created!*`,
      `🏢 *${tenant.businessName}*`,
      ``,
      `📄 *PO Number:* *${po.orderNumber}*`,
      `🏭 *Supplier:* ${supplier.supplierName} (${supplier.supplierCode})`,
      `📅 *Date:* ${today}`,
      `🧾 *Tax Mode:* ${taxMode.replace("_", " ")}`,
      ``,
      `*Items:*`,
      itemLines,
      ``,
      `💰 *Total Amount:* *${inr((po.totalAmountPaise || 0) / 100)}*`,
      viewUrl ? `🔗 View / PDF: ${viewUrl}` : null,
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

async function createSalesQuotationAction({ tenantId, userId, customerQuery, items, notes }) {
  const { tenant, tenantId: tId, models } = await resolveTenantAndModels(tenantId);
  const actorId = await resolveActorUserId({ tenant, userId });

  const { customer } = await findCustomer(models, tId, customerQuery);
  if (!customer) {
    const sample = await models.Customer.find({ tenantId: tId, isDeleted: { $ne: true }, status: "Active" })
      .limit(6)
      .select("customerCode customerName")
      .lean();
    const avail = sample.length
      ? `\nAvailable customers: ${sample.map((c) => `${c.customerName} (${c.customerCode})`).join(", ")}`
      : "";
    return {
      success: false,
      message: `❌ Customer matching *"${customerQuery}"* not found in *${tenant.businessName}*.${avail}`,
    };
  }

  let resolvedItems;
  try {
    resolvedItems = await resolveResolvedItems({ models, tenantId: tId, itemsInput: items, priceSide: "sale" });
  } catch (err) {
    return { success: false, message: `❌ ${err.message}` };
  }

  const taxMode = resolveTaxMode(tenant, customer, resolvedItems);
  const today = getTodayIstYmd();
  const validUntilDate = new Date(`${today}T00:00:00.000Z`);
  validUntilDate.setUTCDate(validUntilDate.getUTCDate() + 15);
  const validUntil = validUntilDate.toISOString().slice(0, 10);

  const sq = await salesQuotationService.createQuotation({
    tenant,
    userId: actorId,
    ipAddress: "whatsapp-ai",
    payload: {
      customerId: String(customer._id),
      quotationDate: today,
      validUntil,
      paymentTerms: customer.paymentTerms || "Due on Receipt",
      taxMode,
      notes: notes || "Created via WhatsApp AI",
      items: resolvedItems.map((it) => ({
        productId: String(it.product._id),
        productCode: it.product.productCode,
        productName: it.product.name,
        productType: it.product.type || "GOODS",
        unit: it.product.unit || "NOS",
        hsnSacCode: it.product.hsnSacCode || null,
        quantity: it.quantity,
        unitRatePaise: it.unitRatePaise,
        discountPercent: it.discountPercent,
        gstRate: taxMode === "NONE" ? 0 : it.gstRate,
      })),
    },
  });

  if (sq?.quotationNumber) {
    queueDocumentShare({
      tenant,
      userId: actorId,
      docType: "salesQuotation",
      ref: sq.quotationNumber,
      isAuto: true,
    });
  }

  const viewUrl = buildViewUrl({ tenantId: tId, docType: "salesQuotation", ref: sq.quotationNumber });
  return {
    success: true,
    data: sq,
    message: [
      `✅ *Sales Quotation Created!*`,
      `📄 *Quotation No:* *${sq.quotationNumber}*`,
      `👤 *Customer:* ${customer.customerName} (${customer.customerCode})`,
      `📅 *Date:* ${today} (Valid till ${validUntil})`,
      `💰 *Total Amount:* *${inr((sq.totalAmountPaise || 0) / 100)}*`,
      viewUrl ? `🔗 View / PDF: ${viewUrl}` : null,
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

async function createSalesOrderAction({ tenantId, userId, customerQuery, items, notes }) {
  const { tenant, tenantId: tId, models } = await resolveTenantAndModels(tenantId);
  const actorId = await resolveActorUserId({ tenant, userId });

  const { customer } = await findCustomer(models, tId, customerQuery);
  if (!customer) {
    return { success: false, message: `❌ Customer matching *"${customerQuery}"* not found.` };
  }

  let resolvedItems;
  try {
    resolvedItems = await resolveResolvedItems({ models, tenantId: tId, itemsInput: items, priceSide: "sale" });
  } catch (err) {
    return { success: false, message: `❌ ${err.message}` };
  }

  const taxMode = resolveTaxMode(tenant, customer, resolvedItems);
  const today = getTodayIstYmd();

  const so = await salesOrderService.createSalesOrder({
    tenant,
    userId: actorId,
    ipAddress: "whatsapp-ai",
    payload: {
      customerId: String(customer._id),
      orderDate: today,
      taxMode,
      paymentTerms: customer.paymentTerms || "Due on Receipt",
      notes: notes || "Created via WhatsApp AI",
      items: resolvedItems.map((it) => ({
        productId: String(it.product._id),
        quantity: it.quantity,
        unitRatePaise: it.unitRatePaise,
        discountPercent: it.discountPercent,
        gstRate: taxMode === "NONE" ? 0 : it.gstRate,
      })),
    },
  });

  if (so?.orderNumber) {
    queueDocumentShare({
      tenant,
      userId: actorId,
      docType: "salesOrder",
      ref: so.orderNumber,
      isAuto: true,
    });
  }

  const viewUrl = buildViewUrl({ tenantId: tId, docType: "salesOrder", ref: so.orderNumber });
  return {
    success: true,
    data: so,
    message: [
      `✅ *Sales Order Created!*`,
      `📄 *Order No:* *${so.orderNumber}*`,
      `👤 *Customer:* ${customer.customerName} (${customer.customerCode})`,
      `💰 *Total Amount:* *${inr((so.totalAmountPaise || 0) / 100)}*`,
      viewUrl ? `🔗 View / PDF: ${viewUrl}` : null,
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

async function createSalesInvoiceAction({ tenantId, userId, customerQuery, items, notes }) {
  const { tenant, tenantId: tId, models } = await resolveTenantAndModels(tenantId);
  const actorId = await resolveActorUserId({ tenant, userId });

  const { customer } = await findCustomer(models, tId, customerQuery);
  if (!customer) {
    return { success: false, message: `❌ Customer matching *"${customerQuery}"* not found.` };
  }

  let resolvedItems;
  try {
    resolvedItems = await resolveResolvedItems({ models, tenantId: tId, itemsInput: items, priceSide: "sale" });
  } catch (err) {
    return { success: false, message: `❌ ${err.message}` };
  }

  const taxMode = resolveTaxMode(tenant, customer, resolvedItems);
  const today = getTodayIstYmd();

  const payloadBase = {
    customerId: String(customer._id),
    invoiceDate: today,
    dueDate: today,
    paymentTerms: customer.paymentTerms || "Due on Receipt",
    taxMode,
    updateStock: true,
    notes: notes || "Created via WhatsApp AI",
    items: resolvedItems.map((it) => ({
      productId: String(it.product._id),
      quantity: it.quantity,
      unitRate: it.rate,
      discountPercent: it.discountPercent,
      gstRate: taxMode === "NONE" ? 0 : it.gstRate,
    })),
  };

  let inv;
  try {
    inv = await salesInvoiceService.createSalesInvoice({
      tenant,
      userId: actorId,
      ipAddress: "whatsapp-ai",
      payload: { ...payloadBase, action: "SAVE_AND_POST" },
    });
  } catch {
    inv = await salesInvoiceService.createSalesInvoice({
      tenant,
      userId: actorId,
      ipAddress: "whatsapp-ai",
      payload: { ...payloadBase, updateStock: false, action: "SAVE_CREATED" },
    });
  }

  if (inv?.invoiceNumber) {
    queueDocumentShare({
      tenant,
      userId: actorId,
      docType: "invoice",
      ref: inv.invoiceNumber,
      isAuto: true,
    });
  }

  const viewUrl = buildViewUrl({ tenantId: tId, docType: "invoice", ref: inv.invoiceNumber });
  return {
    success: true,
    data: inv,
    message: [
      `✅ *Sales Invoice Created!*`,
      `📄 *Invoice No:* *${inv.invoiceNumber}* (${inv.status})`,
      `👤 *Customer:* ${customer.customerName} (${customer.customerCode})`,
      `💰 *Total Amount:* *${inr((inv.totalAmountPaise || 0) / 100)}*`,
      viewUrl ? `🔗 View / PDF: ${viewUrl}` : null,
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

async function createPurchaseBillAction({ tenantId, userId, supplierQuery, items, supplierInvoiceNumber, notes }) {
  const { tenant, tenantId: tId, models } = await resolveTenantAndModels(tenantId);
  const actorId = await resolveActorUserId({ tenant, userId });

  const { supplier } = await findSupplier(models, tId, supplierQuery);
  if (!supplier) {
    return { success: false, message: `❌ Supplier matching *"${supplierQuery}"* not found.` };
  }

  let resolvedItems;
  try {
    resolvedItems = await resolveResolvedItems({ models, tenantId: tId, itemsInput: items, priceSide: "purchase" });
  } catch (err) {
    return { success: false, message: `❌ ${err.message}` };
  }

  const taxMode = resolveTaxMode(tenant, supplier, resolvedItems);
  const today = getTodayIstYmd();

  const bill = await purchaseBillService.createPurchaseBill({
    tenant,
    userId: actorId,
    ipAddress: "whatsapp-ai",
    payload: {
      supplierId: String(supplier._id),
      supplierInvoiceNumber:
        supplierInvoiceNumber || `WA-${today.replace(/-/g, "")}-${Math.floor(1000 + Math.random() * 9000)}`,
      billDate: today,
      dueDate: today,
      paymentTerms: supplier.paymentTerms || "Due on Receipt",
      taxMode,
      updateStock: true,
      action: "SAVE_AND_POST",
      notes: notes || "Created via WhatsApp AI",
      items: resolvedItems.map((it) => ({
        productId: String(it.product._id),
        quantity: it.quantity,
        unitRate: it.rate,
        discountPercent: it.discountPercent,
        gstRate: taxMode === "NONE" ? 0 : it.gstRate,
        taxCreditEligible: taxMode !== "NONE",
      })),
    },
  });

  if (bill?.status === "POSTED" && bill?.billNumber) {
    queueDocumentShare({
      tenant,
      userId: actorId,
      docType: "purchaseBill",
      ref: bill.billNumber,
      isAuto: true,
    });
  }

  const viewUrl = buildViewUrl({ tenantId: tId, docType: "purchaseBill", ref: bill.billNumber });
  return {
    success: true,
    data: bill,
    message: [
      `✅ *Purchase Bill Created!*`,
      `📄 *Bill No:* *${bill.billNumber}* (${bill.status})`,
      `🏭 *Supplier:* ${supplier.supplierName} (${supplier.supplierCode})`,
      `💰 *Total Amount:* *${inr((bill.totalAmountPaise || 0) / 100)}*`,
      viewUrl ? `🔗 View / PDF: ${viewUrl}` : null,
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

async function pickCashOrBankLedger(models, tenantId, method = "CASH") {
  const isCash = String(method || "CASH").toUpperCase() === "CASH";
  const ledgers = await models.Ledger.find({
    tenantId,
    isActive: true,
    type: { $in: ["CASH", "BANK"] },
  }).lean();
  if (!ledgers.length) return null;
  const preferred = ledgers.find((l) => l.type === (isCash ? "CASH" : "BANK"));
  return preferred || ledgers[0];
}

async function createCustomerReceiptAction({ tenantId, userId, customerQuery, amount, paymentMethod = "CASH", notes }) {
  const { tenant, tenantId: tId, models } = await resolveTenantAndModels(tenantId);
  const actorId = await resolveActorUserId({ tenant, userId });

  const { customer } = await findCustomer(models, tId, customerQuery);
  if (!customer) return { success: false, message: `❌ Customer "${customerQuery}" not found.` };

  const amt = Number(amount);
  if (!Number.isFinite(amt) || amt <= 0) {
    return { success: false, message: "❌ Please provide a valid positive receipt amount." };
  }

  const ledger = await pickCashOrBankLedger(models, tId, paymentMethod);
  if (!ledger) return { success: false, message: "❌ No active Cash/Bank ledger found." };

  const unpaid = await models.SalesInvoice.find({
    tenantId: tId,
    customerId: customer._id,
    isDeleted: { $ne: true },
    status: "POSTED",
    paymentStatus: { $ne: "PAID" },
  })
    .sort({ invoiceDate: 1 })
    .lean();

  let remainingPaise = Math.round(amt * 100);
  const allocations = [];
  for (const inv of unpaid) {
    if (remainingPaise <= 0) break;
    const due = Math.max(0, Number(inv.totalAmountPaise || 0) - Number(inv.paidAmountPaise || 0));
    if (due <= 0) continue;
    const alloc = Math.min(due, remainingPaise);
    allocations.push({ salesInvoiceId: String(inv._id), amount: alloc / 100 });
    remainingPaise -= alloc;
  }

  if (!allocations.length) {
    return {
      success: false,
      message: `ℹ️ *${customer.customerName}* has no unpaid posted invoices to allocate ₹${amt.toLocaleString("en-IN")} against.`,
    };
  }

  const allocTotal = allocations.reduce((s, a) => s + a.amount, 0);
  const methodUpper = ["CASH", "BANK_TRANSFER", "UPI", "CHEQUE", "CARD"].includes(String(paymentMethod).toUpperCase())
    ? String(paymentMethod).toUpperCase()
    : "CASH";

  const result = await customerReceiptService.createCustomerReceipt({
    tenant,
    userId: actorId,
    ipAddress: "whatsapp-ai",
    payload: {
      requestId: crypto.randomUUID(),
      customerId: String(customer._id),
      receiptLedgerId: String(ledger._id),
      receiptDate: getTodayIstYmd(),
      receiptMethod: methodUpper,
      amount: Math.round(allocTotal * 100) / 100,
      allocations,
      notes: notes || "Recorded via WhatsApp AI",
    },
  });

  if (result?.receipt?.receiptNumber) {
    queueDocumentShare({
      tenant,
      userId: actorId,
      docType: "customerReceipt",
      ref: result.receipt.receiptNumber,
      isAuto: true,
    });
  }

  return {
    success: true,
    data: result.receipt,
    message: `✅ *Customer Receipt Recorded!*\n📄 *Receipt:* *${result.receipt.receiptNumber}*\n👤 *Customer:* ${customer.customerName}\n💰 *Amount:* *${inr(allocTotal)}* (${methodUpper})`,
  };
}

async function createSupplierPaymentAction({ tenantId, userId, supplierQuery, amount, paymentMethod = "CASH", notes }) {
  const { tenant, tenantId: tId, models } = await resolveTenantAndModels(tenantId);
  const actorId = await resolveActorUserId({ tenant, userId });

  const { supplier } = await findSupplier(models, tId, supplierQuery);
  if (!supplier) return { success: false, message: `❌ Supplier "${supplierQuery}" not found.` };

  const amt = Number(amount);
  if (!Number.isFinite(amt) || amt <= 0) {
    return { success: false, message: "❌ Please provide a valid positive payment amount." };
  }

  const ledger = await pickCashOrBankLedger(models, tId, paymentMethod);
  if (!ledger) return { success: false, message: "❌ No active Cash/Bank ledger found." };

  const unpaid = await models.PurchaseBill.find({
    tenantId: tId,
    supplierId: supplier._id,
    isDeleted: { $ne: true },
    status: "POSTED",
    paymentStatus: { $nin: ["PAID", "SETTLED"] },
  })
    .sort({ billDate: 1 })
    .lean();

  let remainingPaise = Math.round(amt * 100);
  const allocations = [];
  for (const bill of unpaid) {
    if (remainingPaise <= 0) break;
    const due = Math.max(0, Number(bill.totalAmountPaise || 0) - Number(bill.paidAmountPaise || 0));
    if (due <= 0) continue;
    const alloc = Math.min(due, remainingPaise);
    allocations.push({ purchaseBillId: String(bill._id), amount: alloc / 100 });
    remainingPaise -= alloc;
  }

  if (!allocations.length) {
    return {
      success: false,
      message: `ℹ️ Supplier *${supplier.supplierName}* has no unpaid posted bills to allocate ₹${amt.toLocaleString("en-IN")} against.`,
    };
  }

  const allocTotal = allocations.reduce((s, a) => s + a.amount, 0);
  const methodUpper = ["CASH", "BANK_TRANSFER", "UPI", "CHEQUE", "CARD"].includes(String(paymentMethod).toUpperCase())
    ? String(paymentMethod).toUpperCase()
    : "CASH";

  const result = await supplierPaymentService.createSupplierPayment({
    tenant,
    userId: actorId,
    ipAddress: "whatsapp-ai",
    payload: {
      requestId: crypto.randomUUID(),
      supplierId: String(supplier._id),
      paymentLedgerId: String(ledger._id),
      paymentDate: getTodayIstYmd(),
      paymentMethod: methodUpper,
      amount: Math.round(allocTotal * 100) / 100,
      allocations,
      notes: notes || "Recorded via WhatsApp AI",
    },
  });

  if (result?.payment?.paymentNumber) {
    queueDocumentShare({
      tenant,
      userId: actorId,
      docType: "supplierPayment",
      ref: result.payment.paymentNumber,
      isAuto: true,
    });
  }

  return {
    success: true,
    data: result.payment,
    message: `✅ *Supplier Payment Recorded!*\n📄 *Payment Voucher:* *${result.payment.paymentNumber}*\n🏭 *Supplier:* ${supplier.supplierName}\n💸 *Amount:* *${inr(allocTotal)}* (${methodUpper})`,
  };
}

async function createExpenseAction({ tenantId, userId, description, amount, paymentMethod = "CASH", notes }) {
  const { tenant, tenantId: tId, models } = await resolveTenantAndModels(tenantId);
  const actorId = await resolveActorUserId({ tenant, userId });

  const amt = Number(amount);
  if (!Number.isFinite(amt) || amt <= 0) {
    return { success: false, message: "❌ Please provide a valid expense amount." };
  }

  const [payLedger, expLedger] = await Promise.all([
    pickCashOrBankLedger(models, tId, paymentMethod),
    models.Ledger.findOne({
      tenantId: tId,
      isActive: true,
      nature: "EXPENSE",
    })
      .sort({ code: 1 })
      .lean(),
  ]);

  if (!payLedger || !expLedger) {
    return { success: false, message: "❌ Cash/Bank or Expense ledger is not configured yet." };
  }

  const methodUpper = ["CASH", "BANK_TRANSFER", "UPI", "CHEQUE", "CARD"].includes(String(paymentMethod).toUpperCase())
    ? String(paymentMethod).toUpperCase()
    : "CASH";

  const { expense } = await expenseService.createExpense({
    tenant,
    userId: actorId,
    ipAddress: "whatsapp-ai",
    payload: {
      requestId: crypto.randomUUID(),
      expenseDate: getTodayIstYmd(),
      paymentMode: "PAID",
      paymentMethod: methodUpper,
      paymentLedgerId: String(payLedger._id),
      taxMode: "NONE",
      payeeName: description || "General Expense",
      notes: notes || "Created via WhatsApp AI",
      lines: [
        {
          expenseLedgerId: String(expLedger._id),
          description: description || "Business Expense",
          amount: Math.round(amt * 100) / 100,
          gstRate: 0,
        },
      ],
    },
  });

  return {
    success: true,
    data: expense,
    message: `✅ *Expense Recorded!*\n📄 *Voucher:* *${expense.expenseNumber}*\n📝 *For:* ${description}\n💸 *Amount:* *${inr(amt)}* (${methodUpper})`,
  };
}

async function createCustomerAction({ tenantId, userId, customerName, phone, email, gstNo }) {
  const { tenant, models } = await resolveTenantAndModels(tenantId);
  const actorId = await resolveActorUserId({ tenant, userId });
  const c = await customerService.createCustomer({
    tenant,
    userId: actorId,
    ipAddress: "whatsapp-ai",
    payload: {
      customerName: String(customerName || "").trim(),
      customerType: gstNo ? "Business" : "Individual",
      ...(phone ? { phone: String(phone).trim() } : {}),
      ...(email ? { email: String(email).trim() } : {}),
      ...(gstNo ? { gstNo: String(gstNo).trim().toUpperCase() } : {}),
    },
  });
  return {
    success: true,
    data: c,
    message: `✅ *Customer Created!*\n👤 *Name:* ${c.customerName}\n🆔 *Code:* *${c.customerCode}*${c.phone ? `\n📞 *Phone:* ${c.phone}` : ""}`,
  };
}

async function createSupplierAction({ tenantId, userId, supplierName, phone, email, gstNo }) {
  const { tenant } = await resolveTenantAndModels(tenantId);
  const actorId = await resolveActorUserId({ tenant, userId });
  const s = await supplierService.createSupplier({
    tenant,
    userId: actorId,
    ipAddress: "whatsapp-ai",
    payload: {
      supplierName: String(supplierName || "").trim(),
      supplierType: gstNo ? "Business" : "Individual",
      ...(phone ? { phone: String(phone).trim() } : {}),
      ...(email ? { email: String(email).trim() } : {}),
      ...(gstNo ? { gstNo: String(gstNo).trim().toUpperCase() } : {}),
    },
  });
  return {
    success: true,
    data: s,
    message: `✅ *Supplier Created!*\n🏭 *Name:* ${s.supplierName}\n🆔 *Code:* *${s.supplierCode}*${s.phone ? `\n📞 *Phone:* ${s.phone}` : ""}`,
  };
}

async function createProductAction({ tenantId, userId, name, productCode, salePrice = 0, purchasePrice = 0, gstRate = 18, unit = "NOS" }) {
  const { tenant } = await resolveTenantAndModels(tenantId);
  const actorId = await resolveActorUserId({ tenant, userId });
  const cleanCode =
    String(productCode || "").trim().toUpperCase() ||
    undefined;

  const p = await productService.createProduct({
    tenant,
    userId: actorId,
    ipAddress: "whatsapp-ai",
    payload: {
      name: String(name || "").trim(),
      ...(cleanCode ? { productCode: cleanCode } : {}),
      type: "GOODS",
      unit: String(unit || "NOS").toUpperCase(),
      gstRate: nearestGstRate(gstRate),
      salePrice: Number(salePrice) || 0,
      purchasePrice: Number(purchasePrice) || 0,
      trackInventory: true,
    },
  });

  return {
    success: true,
    data: p,
    message: `✅ *Product Created!*\n📦 *Name:* ${p.name}\n🆔 *Code:* *${p.productCode}*\n💰 *Sale:* ${inr(p.salePrice)} | *Purchase:* ${inr(p.purchasePrice)} | *GST:* ${p.gstRate}%`,
  };
}

/* ============================================================================
 * NATURAL LANGUAGE CREATION PARSER (Works 100% even without external LLM)
 * ============================================================================ */

function extractItemsClause(segment) {
  if (!segment) return [];
  const chunks = String(segment)
    .split(/,|\band\b/i)
    .map((c) => c.trim())
    .filter(Boolean);

  const items = [];
  for (const chunk of chunks) {
    let work = chunk;
    let quantity = 1;
    let rate = undefined;

    const rateMatch = work.match(/(?:@|rate|price|at)\s*(?:rs\.?|₹)?\s*(\d+(?:\.\d{1,2})?)/i);
    if (rateMatch) {
      rate = Number(rateMatch[1]);
      work = work.replace(rateMatch[0], " ");
    }

    const qtyMatch =
      work.match(/(?:qty|quantity|nos|pcs|units?|x)\s*[:=-]?\s*(\d+(?:\.\d{1,3})?)/i) ||
      work.match(/\b(\d+(?:\.\d{1,3})?)\s*(?:qty|nos|pcs|units?|kg|ltr|box|pack)\b/i);
    if (qtyMatch) {
      quantity = Number(qtyMatch[1]);
      work = work.replace(qtyMatch[0], " ");
    }

    work = work
      .replace(/\b(?:with|and|material\s*code|item\s*code|product\s*code|sku|material|product|item|code|for)\b/gi, " ")
      .replace(/\s+/g, " ")
      .trim();

    if (work) {
      items.push({ productQuery: work, quantity, ...(rate !== undefined ? { rate } : {}) });
    }
  }
  return items;
}

function parsePartyAndItems(text, docKeywordsPattern) {
  // Strip leading command verb + doc type
  let body = text
    .replace(new RegExp(`^(?:please\\s+)?(?:create|make|new|add|generate|raise|issue)\\s+(?:a\\s+|new\\s+)?${docKeywordsPattern}\\b`, "i"), "")
    .trim();

  // Pattern A: "for <party> (and/with)? (material/item/product/PR001...)"
  let partyQuery = "";
  let itemSegment = "";

  const splitMarkers = /\b(?:and\s+(?:material|item|product)|material\s*code|product\s*code|item\s*code|material|items?|products?|with)\b/i;
  const markerMatch = body.match(splitMarkers);

  if (markerMatch) {
    const idx = markerMatch.index;
    partyQuery = body.slice(0, idx).replace(/^(?:for|to|of|supplier|vendor|customer)\s+/i, "").trim();
    itemSegment = body.slice(idx).trim();
  } else {
    // Fallback: look for explicit code like PR001 / SKU anywhere after party
    const codeMatch = body.match(/\b(PR\d+|[A-Z]{2,5}\d{2,})\b/i);
    if (codeMatch) {
      partyQuery = body.slice(0, codeMatch.index).replace(/^(?:for|to|of|supplier|vendor|customer)\s+/i, "").replace(/\b(?:and|code)\s*$/i, "").trim();
      itemSegment = body.slice(codeMatch.index).trim();
    }
  }

  partyQuery = partyQuery.replace(/^(?:for|to|of|supplier|vendor|customer)\s+/i, "").trim();
  const items = extractItemsClause(itemSegment);
  return { partyQuery, items };
}

/**
 * Parses and executes creation commands directly from WhatsApp text.
 * Returns null if the message is not a recognized creation command.
 */
async function tryExecuteCreationCommand({ text, tenantId, userId }) {
  const clean = String(text || "").trim();
  if (!/^(?:please\s+)?(?:create|make|new|add|generate|raise|record|paid|received)\b/i.test(clean)) {
    return null;
  }

  // 1. Purchase Order: "create po for adi and material code PR001"
  if (/^(?:please\s+)?(?:create|make|new|add|generate|raise)\s+(?:a\s+|new\s+)?(?:po|purchase\s*order)\b/i.test(clean)) {
    const { partyQuery, items } = parsePartyAndItems(clean, "(?:po|purchase\\s*order)");
    if (!partyQuery || !items.length) {
      return {
        success: false,
        message: "To create a Purchase Order, send:\n*create po for <supplier> material code <PR001> qty <1>*",
      };
    }
    return createPurchaseOrderAction({ tenantId, userId, supplierQuery: partyQuery, items });
  }

  // 2. Sales Quotation: "create quotation for cu003 item PR001 qty 2"
  if (/^(?:please\s+)?(?:create|make|new|add|generate|raise)\s+(?:a\s+|new\s+)?(?:sq|quotation|quote|sales\s*quotation|estimate)\b/i.test(clean)) {
    const { partyQuery, items } = parsePartyAndItems(clean, "(?:sq|sales\\s*quotation|quotation|quote|estimate)");
    if (!partyQuery || !items.length) {
      return {
        success: false,
        message: "To create a Sales Quotation, send:\n*create quotation for <customer> item <PR001> qty <1>*",
      };
    }
    return createSalesQuotationAction({ tenantId, userId, customerQuery: partyQuery, items });
  }

  // 3. Sales Order: "create sales order for aditya item PR001 qty 3"
  if (/^(?:please\s+)?(?:create|make|new|add|generate|raise)\s+(?:a\s+|new\s+)?(?:so|sales\s*order)\b/i.test(clean)) {
    const { partyQuery, items } = parsePartyAndItems(clean, "(?:so|sales\\s*order)");
    if (!partyQuery || !items.length) {
      return {
        success: false,
        message: "To create a Sales Order, send:\n*create sales order for <customer> item <PR001> qty <1>*",
      };
    }
    return createSalesOrderAction({ tenantId, userId, customerQuery: partyQuery, items });
  }

  // 4. Purchase Bill: "create purchase bill for manoj item PR001 qty 5"
  if (/^(?:please\s+)?(?:create|make|new|add|generate|raise)\s+(?:a\s+|new\s+)?(?:pb|purchase\s*bill|purchase\s*invoice)\b/i.test(clean)) {
    const { partyQuery, items } = parsePartyAndItems(clean, "(?:pb|purchase\\s*bill|purchase\\s*invoice)");
    if (!partyQuery || !items.length) {
      return {
        success: false,
        message: "To create a Purchase Bill, send:\n*create purchase bill for <supplier> item <PR001> qty <1>*",
      };
    }
    return createPurchaseBillAction({ tenantId, userId, supplierQuery: partyQuery, items });
  }

  // 5. Sales Invoice / Quick Bill: "create invoice for aditya item PR001 qty 2"
  if (/^(?:please\s+)?(?:create|make|new|add|generate|raise)\s+(?:a\s+|new\s+)?(?:si|invoice|sales\s*invoice|bill|quick\s*bill)\b/i.test(clean)) {
    const { partyQuery, items } = parsePartyAndItems(clean, "(?:si|sales\\s*invoice|invoice|quick\\s*bill|bill)");
    if (!partyQuery || !items.length) {
      return {
        success: false,
        message: "To create a Sales Invoice, send:\n*create invoice for <customer> item <PR001> qty <1>*",
      };
    }
    return createSalesInvoiceAction({ tenantId, userId, customerQuery: partyQuery, items });
  }

  // 6. Customer Receipt: "record receipt from aditya 5000 upi"
  if (/^(?:please\s+)?(?:create|add|record)\s+(?:a\s+)?(?:receipt|customer\s*receipt|collection)\b/i.test(clean)) {
    const amtMatch = clean.match(/(\d+(?:\.\d{1,2})?)/);
    const methodMatch = clean.match(/\b(cash|upi|bank|cheque|card)\b/i);
    const party = clean
      .replace(/^(?:please\s+)?(?:create|add|record)\s+(?:a\s+)?(?:customer\s*)?(?:receipt|collection)\s*(?:from|for|of)?/i, "")
      .replace(amtMatch ? amtMatch[0] : "", "")
      .replace(/\b(?:cash|upi|bank|cheque|card|via|by|rs\.?|₹)\b/gi, "")
      .trim();
    if (party && amtMatch) {
      return createCustomerReceiptAction({
        tenantId,
        userId,
        customerQuery: party,
        amount: Number(amtMatch[1]),
        paymentMethod: methodMatch?.[1]?.toUpperCase() === "BANK" ? "BANK_TRANSFER" : methodMatch?.[1] || "CASH",
      });
    }
  }

  // 7. Supplier Payment: "record payment to manoj 2000 cash"
  if (/^(?:please\s+)?(?:create|add|record)\s+(?:a\s+)?(?:payment|supplier\s*payment|pay)\b/i.test(clean)) {
    const amtMatch = clean.match(/(\d+(?:\.\d{1,2})?)/);
    const methodMatch = clean.match(/\b(cash|upi|bank|cheque|card)\b/i);
    const party = clean
      .replace(/^(?:please\s+)?(?:create|add|record)\s+(?:a\s+)?(?:supplier\s*)?(?:payment|pay)\s*(?:to|for|of)?/i, "")
      .replace(amtMatch ? amtMatch[0] : "", "")
      .replace(/\b(?:cash|upi|bank|cheque|card|via|by|rs\.?|₹)\b/gi, "")
      .trim();
    if (party && amtMatch) {
      return createSupplierPaymentAction({
        tenantId,
        userId,
        supplierQuery: party,
        amount: Number(amtMatch[1]),
        paymentMethod: methodMatch?.[1]?.toUpperCase() === "BANK" ? "BANK_TRANSFER" : methodMatch?.[1] || "CASH",
      });
    }
  }

  // 8. Expense: "add expense office tea 250 cash"
  if (/^(?:please\s+)?(?:create|add|record)\s+(?:an?\s+)?expense\b/i.test(clean)) {
    const amtMatch = clean.match(/(\d+(?:\.\d{1,2})?)/);
    const methodMatch = clean.match(/\b(cash|upi|bank|cheque|card)\b/i);
    const desc = clean
      .replace(/^(?:please\s+)?(?:create|add|record)\s+(?:an?\s+)?expense\s*(?:for|of)?/i, "")
      .replace(amtMatch ? amtMatch[0] : "", "")
      .replace(/\b(?:cash|upi|bank|cheque|card|via|by|rs\.?|₹)\b/gi, "")
      .trim();
    if (amtMatch) {
      return createExpenseAction({
        tenantId,
        userId,
        description: desc || "Business Expense",
        amount: Number(amtMatch[1]),
        paymentMethod: methodMatch?.[1]?.toUpperCase() === "BANK" ? "BANK_TRANSFER" : methodMatch?.[1] || "CASH",
      });
    }
  }

  // 9. Supplier / Customer / Product master creation
  if (/^(?:please\s+)?(?:create|add|new)\s+(?:supplier|vendor)\b/i.test(clean)) {
    const phoneMatch = clean.match(/\b(\d{10})\b/);
    const gstMatch = clean.match(/\b([0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z])\b/i);
    const name = clean
      .replace(/^(?:please\s+)?(?:create|add|new)\s+(?:supplier|vendor)\s*(?:named?)?/i, "")
      .replace(phoneMatch ? phoneMatch[0] : "", "")
      .replace(gstMatch ? gstMatch[0] : "", "")
      .replace(/\b(?:phone|mobile|ph|gst|gstin|with)\b/gi, "")
      .trim();
    if (name) {
      return createSupplierAction({
        tenantId,
        userId,
        supplierName: name,
        phone: phoneMatch?.[1],
        gstNo: gstMatch?.[1],
      });
    }
  }

  if (/^(?:please\s+)?(?:create|add|new)\s+customer\b/i.test(clean)) {
    const phoneMatch = clean.match(/\b(\d{10})\b/);
    const gstMatch = clean.match(/\b([0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z])\b/i);
    const name = clean
      .replace(/^(?:please\s+)?(?:create|add|new)\s+customer\s*(?:named?)?/i, "")
      .replace(phoneMatch ? phoneMatch[0] : "", "")
      .replace(gstMatch ? gstMatch[0] : "", "")
      .replace(/\b(?:phone|mobile|ph|gst|gstin|with)\b/gi, "")
      .trim();
    if (name) {
      return createCustomerAction({
        tenantId,
        userId,
        customerName: name,
        phone: phoneMatch?.[1],
        gstNo: gstMatch?.[1],
      });
    }
  }

  if (/^(?:please\s+)?(?:create|add|new)\s+product\b/i.test(clean)) {
    const priceMatch = clean.match(/(?:sale\s*price|price|rate)\s*(\d+(?:\.\d{1,2})?)/i);
    const purchMatch = clean.match(/(?:purchase\s*price|cost)\s*(\d+(?:\.\d{1,2})?)/i);
    const gstMatch = clean.match(/gst\s*(\d{1,2})/i);
    const name = clean
      .replace(/^(?:please\s+)?(?:create|add|new)\s+product\s*(?:named?)?/i, "")
      .replace(priceMatch ? priceMatch[0] : "", "")
      .replace(purchMatch ? purchMatch[0] : "", "")
      .replace(gstMatch ? gstMatch[0] : "", "")
      .trim();
    if (name) {
      return createProductAction({
        tenantId,
        userId,
        name,
        salePrice: priceMatch ? Number(priceMatch[1]) : 0,
        purchasePrice: purchMatch ? Number(purchMatch[1]) : 0,
        gstRate: gstMatch ? Number(gstMatch[1]) : 18,
      });
    }
  }

  return null;
}

module.exports = {
  createPurchaseOrderAction,
  createSalesQuotationAction,
  createSalesOrderAction,
  createSalesInvoiceAction,
  createPurchaseBillAction,
  createCustomerReceiptAction,
  createSupplierPaymentAction,
  createExpenseAction,
  createCustomerAction,
  createSupplierAction,
  createProductAction,
  tryExecuteCreationCommand,
};
