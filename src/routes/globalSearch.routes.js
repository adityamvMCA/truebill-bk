const express = require("express");
const verifyToken = require("../middleware/authMiddleware");
const resolveTenant = require("../middleware/tenantMiddleware");
const { hasPermission } = require("../utils/permissions");
const { getReadyTenantConnection } = require("../tenancy/tenantConnectionManager");
const { getTenantAccountingModels } = require("../tenancy/tenantAccountingModels");

const router = express.Router();
router.use(verifyToken, resolveTenant);

const escapeRegex = (v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const SEARCH_SOURCES = [
  {
    key: "customers",
    label: "Customers",
    permission: "customer.view",
    modelKey: "Customer",
    fields: ["customerName", "customerCode", "phone", "mobile", "email", "gstNo"],
    select: "customerName customerCode phone mobile email",
    sort: { customerName: 1 },
    map: (d) => ({
      id: d._id,
      type: "customer",
      category: "Customers",
      title: d.customerName,
      subtitle: [d.customerCode, d.phone || d.mobile, d.email].filter(Boolean).join(" · "),
      route: `/customers/edit/${encodeURIComponent(d.customerCode)}`,
    }),
  },
  {
    key: "suppliers",
    label: "Suppliers",
    permission: "supplier.view",
    modelKey: "Supplier",
    fields: ["supplierName", "supplierCode", "phone", "mobile", "email", "gstNo"],
    select: "supplierName supplierCode phone mobile email",
    sort: { supplierName: 1 },
    map: (d) => ({
      id: d._id,
      type: "supplier",
      category: "Suppliers",
      title: d.supplierName,
      subtitle: [d.supplierCode, d.phone || d.mobile, d.email].filter(Boolean).join(" · "),
      route: `/suppliers`,
    }),
  },
  {
    key: "products",
    label: "Products",
    permission: "product.view",
    modelKey: "Product",
    fields: ["name", "productCode", "sku", "hsnSacCode"],
    select: "name productCode unit sellingPricePaise currentStock",
    sort: { name: 1 },
    map: (d) => ({
      id: d._id,
      type: "product",
      category: "Products",
      title: d.name,
      subtitle: [d.productCode, d.unit].filter(Boolean).join(" · "),
      route: `/inventory/products`,
    }),
  },
  {
    key: "salesInvoices",
    label: "Sales Invoices",
    permission: "salesInvoice.view",
    modelKey: "SalesInvoice",
    fields: ["invoiceNumber", "customerName", "customerCode"],
    select: "invoiceNumber customerName totalAmountPaise status invoiceDate",
    sort: { invoiceDate: -1, createdAt: -1 },
    map: (d) => ({
      id: d._id,
      type: "invoice",
      category: "Sales Invoices",
      title: d.invoiceNumber,
      subtitle: [d.customerName, d.status].filter(Boolean).join(" · "),
      amountPaise: d.totalAmountPaise,
      route: `/sales/invoices/view/${encodeURIComponent(d.invoiceNumber)}`,
    }),
  },
  {
    key: "salesOrders",
    label: "Sales Orders",
    permission: "salesOrder.view",
    modelKey: "SalesOrder",
    fields: ["orderNumber", "customerName", "customerCode", "sourceQuotationNumber"],
    select: "orderNumber customerName totalAmountPaise status orderDate",
    sort: { orderDate: -1, createdAt: -1 },
    map: (d) => ({
      id: d._id,
      type: "salesOrder",
      category: "Sales Orders",
      title: d.orderNumber,
      subtitle: [d.customerName, d.status].filter(Boolean).join(" · "),
      amountPaise: d.totalAmountPaise,
      route: `/sales/orders`,
    }),
  },
  {
    key: "salesQuotations",
    label: "Sales Quotations",
    permission: "salesQuotation.view",
    modelKey: "SalesQuotation",
    fields: ["quotationNumber", "customerName", "enquiryReference"],
    select: "quotationNumber revision customerName totalAmountPaise status",
    sort: { quotationDate: -1, revision: -1 },
    map: (d) => ({
      id: d._id,
      type: "salesQuotation",
      category: "Sales Quotations",
      title: `${d.quotationNumber} (R${d.revision || 1})`,
      subtitle: [d.customerName, d.status].filter(Boolean).join(" · "),
      amountPaise: d.totalAmountPaise,
      route: `/sales/quotations/view/${encodeURIComponent(d.quotationNumber)}/${d.revision || 1}`,
    }),
  },
  {
    key: "deliveryNotes",
    label: "Delivery Notes",
    permission: "deliveryNote.view",
    modelKey: "DeliveryNote",
    fields: ["deliveryNoteNumber", "customerName", "sourceSalesOrderNumber", "vehicleNumber"],
    select: "deliveryNoteNumber customerName status deliveryDate",
    sort: { deliveryDate: -1, createdAt: -1 },
    map: (d) => ({
      id: d._id,
      type: "delivery",
      category: "Delivery Notes",
      title: d.deliveryNoteNumber,
      subtitle: [d.customerName, d.status].filter(Boolean).join(" · "),
      route: `/sales/delivery`,
    }),
  },
  {
    key: "customerReceipts",
    label: "Customer Receipts",
    permission: "customerReceipt.view",
    modelKey: "CustomerReceipt",
    fields: ["receiptNumber", "customerName", "referenceNumber"],
    select: "receiptNumber customerName amountPaise receiptMethod",
    sort: { receiptDate: -1, createdAt: -1 },
    map: (d) => ({
      id: d._id,
      type: "customerReceipt",
      category: "Customer Receipts",
      title: d.receiptNumber,
      subtitle: [d.customerName, d.receiptMethod].filter(Boolean).join(" · "),
      amountPaise: d.amountPaise,
      route: `/sales/customer-receipts/${encodeURIComponent(d.receiptNumber)}`,
    }),
  },
  {
    key: "purchaseBills",
    label: "Purchase Bills",
    permission: "purchaseBill.view",
    modelKey: "PurchaseBill",
    fields: ["billNumber", "supplierName", "supplierInvoiceNumber"],
    select: "billNumber supplierName supplierInvoiceNumber totalAmountPaise status",
    sort: { billDate: -1, createdAt: -1 },
    map: (d) => ({
      id: d._id,
      type: "purchaseBill",
      category: "Purchase Bills",
      title: d.billNumber,
      subtitle: [d.supplierName, d.supplierInvoiceNumber, d.status].filter(Boolean).join(" · "),
      amountPaise: d.totalAmountPaise,
      route: `/purchase/invoices/view/${encodeURIComponent(d.billNumber)}`,
    }),
  },
  {
    key: "purchaseOrders",
    label: "Purchase Orders",
    permission: "purchaseOrder.view",
    modelKey: "PurchaseOrder",
    fields: ["orderNumber", "sourceQuotationNumber", "notes"],
    select: "orderNumber totalAmountPaise status orderDate",
    sort: { orderDate: -1, createdAt: -1 },
    map: (d) => ({
      id: d._id,
      type: "purchaseOrder",
      category: "Purchase Orders",
      title: d.orderNumber,
      subtitle: d.status || "CREATED",
      amountPaise: d.totalAmountPaise,
      route: `/purchase/orders/${encodeURIComponent(d.orderNumber)}`,
    }),
  },
  {
    key: "purchaseRequisitions",
    label: "Purchase Requisitions",
    permission: "purchaseRequisition.view",
    modelKey: "PurchaseRequisition",
    fields: ["requisitionNumber", "department", "purpose"],
    select: "requisitionNumber department priority status",
    sort: { requisitionDate: -1, createdAt: -1 },
    map: (d) => ({
      id: d._id,
      type: "purchaseRequisition",
      category: "Requisitions",
      title: d.requisitionNumber,
      subtitle: [d.department, d.priority, d.status].filter(Boolean).join(" · "),
      route: `/purchase/requisitions/${encodeURIComponent(d.requisitionNumber)}`,
    }),
  },
  {
    key: "supplierPayments",
    label: "Supplier Payments",
    permission: "supplierPayment.view",
    modelKey: "SupplierPayment",
    fields: ["paymentNumber", "supplierName", "referenceNumber"],
    select: "paymentNumber supplierName amountPaise paymentMethod",
    sort: { paymentDate: -1, createdAt: -1 },
    map: (d) => ({
      id: d._id,
      type: "supplierPayment",
      category: "Supplier Payments",
      title: d.paymentNumber,
      subtitle: [d.supplierName, d.paymentMethod].filter(Boolean).join(" · "),
      amountPaise: d.amountPaise,
      route: `/purchase/supplier-payments/${encodeURIComponent(d.paymentNumber)}`,
    }),
  },
  {
    key: "expenses",
    label: "Expenses",
    permission: "expense.view",
    modelKey: "Expense",
    fields: ["expenseNumber", "payeeName", "supplierName", "referenceNumber"],
    select: "expenseNumber payeeName supplierName totalAmountPaise status",
    sort: { expenseDate: -1, createdAt: -1 },
    map: (d) => ({
      id: d._id,
      type: "expense",
      category: "Expenses",
      title: d.expenseNumber,
      subtitle: [d.payeeName || d.supplierName || "Expense", d.status].filter(Boolean).join(" · "),
      amountPaise: d.totalAmountPaise,
      route: `/expenses/details/${encodeURIComponent(d.expenseNumber)}`,
    }),
  },
  {
    key: "notes",
    label: "Credit / Debit Notes",
    permission: "ledger.view",
    modelKey: "AccountingNote",
    fields: ["noteNumber", "partyName", "originalDocNumber"],
    select: "noteNumber noteType partyName totalAmountPaise",
    sort: { noteDate: -1, createdAt: -1 },
    map: (d) => ({
      id: d._id,
      type: "accountingNote",
      category: "Credit / Debit Notes",
      title: d.noteNumber,
      subtitle: [d.noteType === "DEBIT_NOTE" ? "Debit Note" : "Credit Note", d.partyName].filter(Boolean).join(" · "),
      amountPaise: d.totalAmountPaise,
      route: `/accounting/notes`,
    }),
  },
  {
    key: "ledgers",
    label: "Ledgers",
    permission: "ledger.view",
    modelKey: "Ledger",
    fields: ["name", "code"],
    select: "name code",
    sort: { name: 1 },
    map: (d) => ({
      id: d._id,
      type: "ledger",
      category: "Ledgers",
      title: d.name,
      subtitle: d.code || "",
      route: `/accounting/ledger/${encodeURIComponent(d.code)}`,
    }),
  },
];

/* GET /api/global-search?q=...&limit=4 */
router.get("/", async (req, res, next) => {
  try {
    const q = String(req.query.q || "").trim();
    const limit = Math.min(8, Math.max(1, Number(req.query.limit) || 4));
    if (!q || q.length < 1) {
      return res.json({ success: true, results: [] });
    }

    const tenantId = req.tenant?._id ?? req.tenant?.id;
    const models = getTenantAccountingModels(getReadyTenantConnection(req.tenant));
    const regex = new RegExp(escapeRegex(q), "i");

    const allowedSources = SEARCH_SOURCES.filter(
      (s) => hasPermission(req.user, s.permission) && models[s.modelKey],
    );

    const groups = await Promise.all(
      allowedSources.map(async (src) => {
        try {
          const docs = await models[src.modelKey]
            .find({
              tenantId,
              isDeleted: { $ne: true },
              $or: src.fields.map((f) => ({ [f]: regex })),
            })
            .select(src.select)
            .sort(src.sort)
            .limit(limit)
            .lean();
          return docs.map(src.map);
        } catch {
          return [];
        }
      }),
    );

    const results = groups.flat();
    return res.json({ success: true, results });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
