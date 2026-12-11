const { buildDocHandler } = require("../../services/documents/documentHelpers");

module.exports = buildDocHandler({
  docType: "eway",
  printKind: "eway",
  messageKind: "invoice",
  permission: "salesInvoice.view",
  modelKey: "SalesInvoice",
  numberField: "invoiceNumber",
  partyKind: "customer",
  dateField: "invoiceDate",
  filenamePrefix: "EWayBill",
  notFoundMessage: "Sales invoice not found for E-Way Bill",
  cancelledMessage: "Cancelled invoices cannot be shared",
});
