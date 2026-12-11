const { buildDocHandler } = require("../../services/documents/documentHelpers");

module.exports = buildDocHandler({
  docType: "purchaseOrder",
  printKind: "purchaseOrder",
  permission: "purchaseOrder.view",
  modelKey: "PurchaseOrder",
  numberField: "orderNumber",
  partyKind: "supplier",
  dateField: "orderDate",
  filenamePrefix: "PurchaseOrder",
  notFoundMessage: "Purchase order not found",
  cancelledMessage: "Cancelled purchase orders cannot be shared",
});
