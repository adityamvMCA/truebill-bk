const { buildDocHandler } = require("../../services/documents/documentHelpers");
const User = require("../../models/User");

const base = buildDocHandler({
  docType: "purchaseRequisition",
  printKind: "purchaseRequisition",
  permission: "purchaseRequisition.view",
  modelKey: "PurchaseRequisition",
  numberField: "requisitionNumber",
  partyKind: "none",
  dateField: "requisitionDate",
  filenamePrefix: "Requisition",
  notFoundMessage: "Purchase requisition not found",
  cancelledMessage: "Cancelled requisitions cannot be shared",
});

module.exports = {
  ...base,
  async phone({ doc }) {
    if (doc?.createdBy) {
      const creator = await User.findById(doc.createdBy).select("phone mobile").lean().catch(() => null);
      if (creator?.phone || creator?.mobile) return creator.phone || creator.mobile;
    }
    return null;
  },
};
