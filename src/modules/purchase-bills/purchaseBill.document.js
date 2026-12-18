const { buildDocHandler } = require("../../services/documents/documentHelpers");

module.exports = buildDocHandler({
  docType: "purchaseBill",
  printKind: "purchaseBill",
  messageKind: "purchaseBill",
  permission: "purchaseBill.view",
  whatsappTemplate:
    process.env.WHATSAPP_PURCHASE_BILL_TEMPLATE || "sales_invoice_bill_truebill",
  modelKey: "PurchaseBill",
  numberField: "billNumber",
  extraNumberFields: ["supplierInvoiceNumber"],
  partyKind: "supplier",
  dateField: "billDate",
  filenamePrefix: "Bill",
  notFoundMessage: "Purchase bill not found",
  cancelledMessage: "Cancelled purchase bills cannot be shared",
});
