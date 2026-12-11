const { buildDocHandler } = require("../../services/documents/documentHelpers");

module.exports = buildDocHandler({
  docType: "purchaseRfq",
  printKind: "purchaseRfq",
  permission: "purchaseRfq.view",
  modelKey: "PurchaseRfq",
  numberField: "rfqNumber",
  partyKind: "none",
  dateField: "rfqDate",
  filenamePrefix: "RFQ",
  notFoundMessage: "Purchase RFQ not found",
  cancelledMessage: "Cancelled RFQs cannot be shared",
});
