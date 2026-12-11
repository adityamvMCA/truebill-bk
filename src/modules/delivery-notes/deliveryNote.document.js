const { buildDocHandler } = require("../../services/documents/documentHelpers");

module.exports = buildDocHandler({
  docType: "delivery",
  printKind: "delivery",
  permission: "deliveryNote.view",
  modelKey: "DeliveryNote",
  numberField: "deliveryNoteNumber",
  partyKind: "customer",
  dateField: "deliveryDate",
  filenamePrefix: "DeliveryNote",
  notFoundMessage: "Delivery note not found",
  cancelledMessage: "Cancelled delivery notes cannot be shared",
});
