const { buildDocHandler } = require("../../../services/documents/documentHelpers");

module.exports = buildDocHandler({
  docType: "expense",
  printKind: "expense",
  permission: "expense.view",
  modelKey: "Expense",
  numberField: "expenseNumber",
  partyKind: "supplierOptional",
  dateField: "expenseDate",
  filenamePrefix: "Expense",
  notFoundMessage: "Expense not found",
  cancelledMessage: "Cancelled expenses cannot be shared",
});
