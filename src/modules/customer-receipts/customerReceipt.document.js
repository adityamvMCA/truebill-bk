const { buildDocHandler } = require("../../services/documents/documentHelpers");

module.exports = buildDocHandler({
  docType: "customerReceipt",
  printKind: "customerReceipt",
  permission: "customerReceipt.view",
  modelKey: "CustomerReceipt",
  numberField: "receiptNumber",
  partyKind: "customer",
  dateField: "receiptDate",
  filenamePrefix: "Receipt",
  notFoundMessage: "Customer receipt not found",
});
