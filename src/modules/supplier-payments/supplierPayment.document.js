const { buildDocHandler } = require("../../services/documents/documentHelpers");

module.exports = buildDocHandler({
  docType: "supplierPayment",
  printKind: "supplierPayment",
  permission: "supplierPayment.view",
  modelKey: "SupplierPayment",
  numberField: "paymentNumber",
  partyKind: "supplier",
  dateField: "paymentDate",
  filenamePrefix: "Payment",
  notFoundMessage: "Supplier payment not found",
});
