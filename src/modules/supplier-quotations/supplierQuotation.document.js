const { buildDocHandler } = require("../../services/documents/documentHelpers");

module.exports = buildDocHandler({
  docType: "supplierQuotation",
  printKind: "supplierQuotation",
  permission: "supplierQuotation.view",
  modelKey: "SupplierQuotation",
  numberField: "quotationNumber",
  partyKind: "supplier",
  dateField: "quotationDate",
  filenamePrefix: "SupplierQuotation",
  notFoundMessage: "Supplier quotation not found",
  cancelledMessage: "Cancelled supplier quotations cannot be shared",
});
