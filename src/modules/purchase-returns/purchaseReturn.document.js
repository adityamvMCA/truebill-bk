const { buildDocHandler } = require("../../services/documents/documentHelpers");

module.exports = buildDocHandler({
  docType: "purchaseReturn",
  printKind: "purchaseReturn",
  permission: "purchaseReturn.view",
  modelKey: "PurchaseReturn",
  numberField: "returnNumber",
  partyKind: "supplier",
  dateField: "returnDate",
  filenamePrefix: "PurchaseReturn",
  notFoundMessage: "Purchase return not found",
  cancelledMessage: "Cancelled purchase returns cannot be shared",
});
