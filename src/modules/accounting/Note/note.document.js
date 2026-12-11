const { buildDocHandler } = require("../../../services/documents/documentHelpers");

module.exports = buildDocHandler({
  docType: "accountingNote",
  printKind: "accountingNote",
  permission: "ledger.view",
  modelKey: "AccountingNote",
  numberField: "noteNumber",
  partyKind: "party",
  dateField: "noteDate",
  filenamePrefix: "Note",
  notFoundMessage: "Credit / Debit note not found",
});
