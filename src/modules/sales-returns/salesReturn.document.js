const { buildDocHandler } = require("../../services/documents/documentHelpers");

module.exports = buildDocHandler({
  docType: "salesReturn",
  printKind: "salesReturn",
  permission: "salesReturn.view",
  modelKey: "SalesReturn",
  numberField: "returnNumber",
  partyKind: "customer",
  dateField: "returnDate",
  filenamePrefix: "SalesReturn",
  notFoundMessage: "Sales return not found",
  cancelledMessage: "Cancelled sales returns cannot be shared",
});
