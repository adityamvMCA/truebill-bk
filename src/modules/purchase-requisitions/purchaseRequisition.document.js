const { buildDocHandler } = require("../../services/documents/documentHelpers");

module.exports = buildDocHandler({
  docType: "purchaseRequisition",
  printKind: "purchaseRequisition",
  permission: "purchaseRequisition.view",
  modelKey: "PurchaseRequisition",
  numberField: "requisitionNumber",
  partyKind: "none",
  dateField: "requisitionDate",
  filenamePrefix: "Requisition",
  notFoundMessage: "Purchase requisition not found",
  cancelledMessage: "Cancelled requisitions cannot be shared",
});
