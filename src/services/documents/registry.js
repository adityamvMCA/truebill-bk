const registry = {
  invoice: require("../../modules/sales-invoices/invoice.document"),
  eway: require("../../modules/sales-invoices/eway.document"),
  delivery: require("../../modules/delivery-notes/deliveryNote.document"),
  salesOrder: require("../../modules/sales-orders/salesOrder.document"),
  salesQuotation: require("../../modules/sales-quotations/salesQuotation.document"),
  salesReturn: require("../../modules/sales-returns/salesReturn.document"),
  purchaseBill: require("../../modules/purchase-bills/purchaseBill.document"),
  purchaseOrder: require("../../modules/purchase-orders/purchaseOrder.document"),
  purchaseReturn: require("../../modules/purchase-returns/purchaseReturn.document"),
  goodsReceipt: require("../../modules/goods-receipts/goodsReceipt.document"),
  purchaseRequisition: require("../../modules/purchase-requisitions/purchaseRequisition.document"),
  purchaseRfq: require("../../modules/purchase-rfqs/purchaseRfq.document"),
  supplierQuotation: require("../../modules/supplier-quotations/supplierQuotation.document"),
  customerReceipt: require("../../modules/customer-receipts/customerReceipt.document"),
  supplierPayment: require("../../modules/supplier-payments/supplierPayment.document"),
  accountingNote: require("../../modules/accounting/Note/note.document"),
  expense: require("../../modules/accounting/Expenses/expense.document"),
};

const getDocumentType = (docType) => {
  const def = registry[docType];
  if (!def) {
    throw Object.assign(new Error("Unknown document type"), { statusCode: 404 });
  }
  return def;
};

module.exports = { getDocumentType, registry };
