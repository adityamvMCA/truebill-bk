const WHATSAPP_MODULE_CATALOG = [
  // Sales & Receivables
  {
    key: "invoice",
    label: "Sales Invoices",
    category: "Sales",
    defaultEnabled: true,
    defaultAutoSend: true,
    defaultTemplateName: "sales_invoice_bill_truebill",
  },
  {
    key: "salesOrder",
    label: "Sales Orders",
    category: "Sales",
    defaultEnabled: true,
    defaultAutoSend: true,
    defaultTemplateName: "sales_order_bill_truebill",
  },
  {
    key: "salesQuotation",
    label: "Sales Quotations",
    category: "Sales",
    defaultEnabled: true,
    defaultAutoSend: false,
    defaultTemplateName: "sales_quotation_bill_truebill",
  },
  {
    key: "delivery",
    label: "Delivery Notes",
    category: "Sales",
    defaultEnabled: true,
    defaultAutoSend: false,
    defaultTemplateName: "delivery_note_bill_truebill",
  },
  {
    key: "salesReturn",
    label: "Sales Returns",
    category: "Sales",
    defaultEnabled: true,
    defaultAutoSend: false,
    defaultTemplateName: "sales_return_bill_truebill",
  },
  {
    key: "customerReceipt",
    label: "Customer Receipts",
    category: "Sales",
    defaultEnabled: true,
    defaultAutoSend: false,
    defaultTemplateName: "customer_receipt_bill_truebill",
  },
  {
    key: "eway",
    label: "E-Way Bills",
    category: "Sales",
    defaultEnabled: true,
    defaultAutoSend: false,
    defaultTemplateName: "eway_bill_truebill",
  },
  {
    key: "paymentReminder",
    label: "Overdue Payment Reminders",
    category: "Sales",
    defaultEnabled: true,
    defaultAutoSend: false,
    defaultTemplateName: "payment_reminder_bill_truebill",
  },

  // Purchase & Payables
  {
    key: "purchaseBill",
    label: "Purchase Bills",
    category: "Purchase",
    defaultEnabled: true,
    defaultAutoSend: false,
    defaultTemplateName: "purchase_bill_truebill",
  },
  {
    key: "purchaseOrder",
    label: "Purchase Orders",
    category: "Purchase",
    defaultEnabled: true,
    defaultAutoSend: false,
    defaultTemplateName: "purchase_order_bill_truebill",
  },
  {
    key: "goodsReceipt",
    label: "Goods Receipt Notes (GRN)",
    category: "Purchase",
    defaultEnabled: true,
    defaultAutoSend: false,
    defaultTemplateName: "goods_receipt_bill_truebill",
  },
  {
    key: "purchaseReturn",
    label: "Purchase Returns",
    category: "Purchase",
    defaultEnabled: true,
    defaultAutoSend: false,
    defaultTemplateName: "purchase_return_bill_truebill",
  },
  {
    key: "supplierPayment",
    label: "Supplier Payments",
    category: "Purchase",
    defaultEnabled: true,
    defaultAutoSend: false,
    defaultTemplateName: "supplier_payment_bill_truebill",
  },
  {
    key: "purchaseRequisition",
    label: "Purchase Requisitions",
    category: "Purchase",
    defaultEnabled: true,
    defaultAutoSend: false,
    defaultTemplateName: "purchase_requisition_bill_truebill",
  },
  {
    key: "purchaseRfq",
    label: "Purchase RFQs",
    category: "Purchase",
    defaultEnabled: true,
    defaultAutoSend: false,
    defaultTemplateName: "purchase_rfq_bill_truebill",
  },
  {
    key: "supplierQuotation",
    label: "Supplier Quotations",
    category: "Purchase",
    defaultEnabled: true,
    defaultAutoSend: false,
    defaultTemplateName: "supplier_quotation_bill_truebill",
  },

  // Accounting & Expenses
  {
    key: "accountingNote",
    label: "Credit / Debit Notes",
    category: "Accounting",
    defaultEnabled: true,
    defaultAutoSend: false,
    defaultTemplateName: "accounting_note_bill_truebill",
  },
  {
    key: "expense",
    label: "Expense Vouchers",
    category: "Accounting",
    defaultEnabled: true,
    defaultAutoSend: false,
    defaultTemplateName: "expense_voucher_bill_truebill",
  },
];

const CATALOG_MAP = new Map(WHATSAPP_MODULE_CATALOG.map((m) => [m.key, m]));

const getDefaultTemplateName = (key) => {
  if (key === "invoice" && process.env.WHATSAPP_SALES_INVOICE_TEMPLATE) {
    return process.env.WHATSAPP_SALES_INVOICE_TEMPLATE;
  }
  const item = key ? CATALOG_MAP.get(key) : null;
  if (item?.defaultTemplateName) return item.defaultTemplateName;
  return process.env.WHATSAPP_SALES_INVOICE_TEMPLATE || "sales_invoice_bill_truebill";
};

const readMapEntry = (mapOrObj, key) => {
  if (!mapOrObj) return undefined;
  if (typeof mapOrObj.get === "function") return mapOrObj.get(key);
  return mapOrObj[key];
};

const resolveModuleRule = (settings, key) => {
  const def = CATALOG_MAP.get(key) || {
    key,
    label: key,
    category: "Sales",
    defaultEnabled: true,
    defaultAutoSend: false,
    defaultTemplateName: getDefaultTemplateName(key),
  };
  const saved = readMapEntry(settings?.moduleRules, key) || {};
  return {
    key: def.key,
    label: def.label,
    category: def.category,
    enabled: saved.enabled !== undefined ? Boolean(saved.enabled) : def.defaultEnabled,
    autoSend: saved.autoSend !== undefined ? Boolean(saved.autoSend) : def.defaultAutoSend,
    defaultTemplateName: def.defaultTemplateName || getDefaultTemplateName(key),
    templateName: String(saved.templateName || "").trim() || getDefaultTemplateName(key),
    headerType: ["image", "document", "none"].includes(saved.headerType)
      ? saved.headerType
      : "image",
    language: String(saved.language || "").trim() || "en",
  };
};

const buildAllModuleRules = (settings) => {
  const out = {};
  for (const item of WHATSAPP_MODULE_CATALOG) {
    out[item.key] = resolveModuleRule(settings, item.key);
  }
  return out;
};

module.exports = {
  WHATSAPP_MODULE_CATALOG,
  getDefaultTemplateName,
  resolveModuleRule,
  buildAllModuleRules,
};
