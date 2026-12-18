const WHATSAPP_MODULE_CATALOG = [
  // Sales & Receivables
  {
    key: "invoice",
    label: "Sales Invoices",
    category: "Sales",
    defaultEnabled: true,
    defaultAutoSend: true,
  },
  {
    key: "salesOrder",
    label: "Sales Orders",
    category: "Sales",
    defaultEnabled: true,
    defaultAutoSend: true,
  },
  {
    key: "salesQuotation",
    label: "Sales Quotations",
    category: "Sales",
    defaultEnabled: true,
    defaultAutoSend: false,
  },
  {
    key: "delivery",
    label: "Delivery Notes",
    category: "Sales",
    defaultEnabled: true,
    defaultAutoSend: false,
  },
  {
    key: "salesReturn",
    label: "Sales Returns",
    category: "Sales",
    defaultEnabled: true,
    defaultAutoSend: false,
  },
  {
    key: "customerReceipt",
    label: "Customer Receipts",
    category: "Sales",
    defaultEnabled: true,
    defaultAutoSend: false,
  },
  {
    key: "eway",
    label: "E-Way Bills",
    category: "Sales",
    defaultEnabled: true,
    defaultAutoSend: false,
  },
  {
    key: "paymentReminder",
    label: "Overdue Payment Reminders",
    category: "Sales",
    defaultEnabled: true,
    defaultAutoSend: false,
  },

  // Purchase & Payables
  {
    key: "purchaseBill",
    label: "Purchase Bills",
    category: "Purchase",
    defaultEnabled: true,
    defaultAutoSend: false,
  },
  {
    key: "purchaseOrder",
    label: "Purchase Orders",
    category: "Purchase",
    defaultEnabled: true,
    defaultAutoSend: false,
  },
  {
    key: "goodsReceipt",
    label: "Goods Receipt Notes (GRN)",
    category: "Purchase",
    defaultEnabled: true,
    defaultAutoSend: false,
  },
  {
    key: "purchaseReturn",
    label: "Purchase Returns",
    category: "Purchase",
    defaultEnabled: true,
    defaultAutoSend: false,
  },
  {
    key: "supplierPayment",
    label: "Supplier Payments",
    category: "Purchase",
    defaultEnabled: true,
    defaultAutoSend: false,
  },
  {
    key: "purchaseRequisition",
    label: "Purchase Requisitions",
    category: "Purchase",
    defaultEnabled: true,
    defaultAutoSend: false,
  },
  {
    key: "purchaseRfq",
    label: "Purchase RFQs",
    category: "Purchase",
    defaultEnabled: true,
    defaultAutoSend: false,
  },
  {
    key: "supplierQuotation",
    label: "Supplier Quotations",
    category: "Purchase",
    defaultEnabled: true,
    defaultAutoSend: false,
  },

  // Accounting & Expenses
  {
    key: "accountingNote",
    label: "Credit / Debit Notes",
    category: "Accounting",
    defaultEnabled: true,
    defaultAutoSend: false,
  },
  {
    key: "expense",
    label: "Expense Vouchers",
    category: "Accounting",
    defaultEnabled: true,
    defaultAutoSend: false,
  },
];

const CATALOG_MAP = new Map(WHATSAPP_MODULE_CATALOG.map((m) => [m.key, m]));

const getDefaultTemplateName = () =>
  process.env.WHATSAPP_SALES_INVOICE_TEMPLATE || "sales_invoice_bill_truebill";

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
  };
  const saved = readMapEntry(settings?.moduleRules, key) || {};
  return {
    key: def.key,
    label: def.label,
    category: def.category,
    enabled: saved.enabled !== undefined ? Boolean(saved.enabled) : def.defaultEnabled,
    autoSend: saved.autoSend !== undefined ? Boolean(saved.autoSend) : def.defaultAutoSend,
    templateName: String(saved.templateName || "").trim() || getDefaultTemplateName(),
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
