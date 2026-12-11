const { buildDocHandler } = require("../../services/documents/documentHelpers");

module.exports = buildDocHandler({
  docType: "goodsReceipt",
  printKind: "goodsReceipt",
  permission: "goodsReceipt.view",
  modelKey: "GoodsReceipt",
  numberField: "receiptNumber",
  partyKind: "supplier",
  dateField: "receiptDate",
  filenamePrefix: "GRN",
  notFoundMessage: "Goods receipt note not found",
  cancelledMessage: "Cancelled goods receipts cannot be shared",
});
