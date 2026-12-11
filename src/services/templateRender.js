const { createDocToken } = require("./documents/documentToken");

const money = (p) =>
  new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" }).format((Number(p) || 0) / 100);

const date = (v) =>
  v ? new Date(v).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" }) : "N/A";

const inferDocTypeAndRef = (doc = {}) => {
  if (doc.resolvedDocType && (doc.resolvedRef || doc.invoiceNumber)) {
    return { docType: doc.resolvedDocType, ref: doc.resolvedRef || doc.invoiceNumber };
  }
  if (doc.deliveryNoteNumber) return { docType: "delivery", ref: doc.deliveryNoteNumber };
  if (doc.expenseNumber) return { docType: "expense", ref: doc.expenseNumber };
  if (doc.noteNumber) return { docType: "accountingNote", ref: doc.noteNumber };
  if (doc.paymentNumber) return { docType: "supplierPayment", ref: doc.paymentNumber };
  if (doc.requisitionNumber) return { docType: "purchaseRequisition", ref: doc.requisitionNumber };
  if (doc.rfqNumber) return { docType: "purchaseRfq", ref: doc.rfqNumber };
  if (doc.returnNumber) {
    const isPurchase = Boolean(doc.purchaseBillId || doc.supplierId || doc.supplierName || doc.supplier);
    return { docType: isPurchase ? "purchaseReturn" : "salesReturn", ref: doc.returnNumber };
  }
  if (doc.quotationNumber) {
    const isSupplierQ = Boolean(doc.supplierId || doc.supplierName || doc.sourceRfqId);
    return { docType: isSupplierQ ? "supplierQuotation" : "salesQuotation", ref: doc.quotationNumber };
  }
  if (doc.orderNumber) {
    const isPO = Boolean(doc.supplierId || doc.supplierName || doc.creationMode === "QUOTATION" || doc.sourceRfqId);
    return { docType: isPO ? "purchaseOrder" : "salesOrder", ref: doc.orderNumber };
  }
  if (doc.receiptNumber) {
    const isCR = Boolean(doc.customerId || doc.receiptLedgerId || doc.allocations);
    return { docType: isCR ? "customerReceipt" : "goodsReceipt", ref: doc.receiptNumber };
  }
  if (doc.billNumber && !doc.isSalesInvoice) {
    return { docType: "purchaseBill", ref: doc.billNumber };
  }
  return { docType: "invoice", ref: doc.invoiceNumber || doc.billNumber || "" };
};

const VARIABLES = {
  customerName: (i) =>
    i.customerName || i.supplierName || i.vendorName || i.partyName || i.payeeName || "Customer",
  invoiceNumber: (i) =>
    i.resolvedRef ||
    i.invoiceNumber ||
    i.billNumber ||
    i.deliveryNoteNumber ||
    i.orderNumber ||
    i.quotationNumber ||
    i.returnNumber ||
    i.receiptNumber ||
    i.paymentNumber ||
    i.noteNumber ||
    i.expenseNumber ||
    i.rfqNumber ||
    i.requisitionNumber ||
    "",
  invoiceDate: (i) =>
    date(
      i.invoiceDate ||
        i.billDate ||
        i.deliveryDate ||
        i.orderDate ||
        i.quotationDate ||
        i.returnDate ||
        i.receiptDate ||
        i.paymentDate ||
        i.noteDate ||
        i.expenseDate ||
        i.rfqDate ||
        i.requisitionDate ||
        i.createdAt,
    ),
  dueDate: (i) => date(i.dueDate || i.expectedDeliveryDate || i.validUntil || i.quotationDueDate),
  totalAmount: (i) =>
    money(
      i.totalAmountPaise !== undefined
        ? i.totalAmountPaise
        : i.amountPaise !== undefined
          ? i.amountPaise
          : i.totalAmount
            ? Math.round(Number(i.totalAmount) * 100)
            : 0,
    ),
  pendingAmount: (i) =>
    money(
      i.outstandingAmountPaise !== undefined
        ? i.outstandingAmountPaise
        : i.balanceAmount
          ? Math.round(Number(i.balanceAmount) * 100)
          : 0,
    ),
  companyName: (i, t) =>
    t?.businessName || t?.companyName || t?.name || process.env.COMPANY_NAME || "Company",
  viewUrl: (i) => {
    try {
      const { docType, ref } = inferDocTypeAndRef(i);
      if (!ref) return "";
      const token = createDocToken({
        tenantId: i.tenantId,
        docType,
        ref,
        ttlMinutes: 90 * 24 * 60,
      });
      const frontendBase = (process.env.FRONTEND_URL || "https://truebill.trustiqtech.com").replace(/\/$/, "");
      return `${frontendBase}/print/${encodeURIComponent(docType)}/${encodeURIComponent(token)}`;
    } catch {
      return "";
    }
  },
};

const SAMPLES = {
  customerName: "Karthik",
  invoiceNumber: "SI002",
  invoiceDate: "01 Nov 2026",
  dueDate: "01 Nov 2026",
  totalAmount: "₹66,312.22",
  pendingAmount: "₹66,312.22",
  companyName: "TrustIQ",
};

const buildValues = (invoice, tenant = null) =>
  Object.fromEntries(
    Object.entries(VARIABLES).map(([k, fn]) => [k, String(fn(invoice, tenant))]),
  );

const keysIn = (text) => {
  const found = [];
  for (const m of String(text).matchAll(/{{\s*(\w+)\s*}}/g)) {
    if (!found.includes(m[1])) found.push(m[1]);
  }
  return found;
};

const renderNamed = (text, values) =>
  String(text).replace(/{{\s*(\w+)\s*}}/g, (_, k) => values[k] ?? "");

/* {{customerName}} -> {{1}} for Meta */
const toPositional = (text, keys) =>
  String(text).replace(/{{\s*(\w+)\s*}}/g, (_, k) => `{{${keys.indexOf(k) + 1}}}`);

module.exports = { VARIABLES, SAMPLES, buildValues, keysIn, renderNamed, toPositional };
