const { buildDocHandler } = require("../../services/documents/documentHelpers");

const base = buildDocHandler({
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

module.exports = {
  ...base,
  async phone({ models, tenantId, doc }) {
    if (Array.isArray(doc?.supplierIds) && doc.supplierIds.length && models?.Supplier) {
      const suppliers = await models.Supplier.find({
        _id: { $in: doc.supplierIds },
        tenantId,
      })
        .select("supplierName name whatsappNumber mobile phone alternatePhone")
        .lean();
      const firstWithPhone = suppliers.find(
        (s) => s.whatsappNumber || s.mobile || s.phone || s.alternatePhone,
      );
      if (firstWithPhone) {
        doc.supplierName =
          doc.supplierName || firstWithPhone.supplierName || firstWithPhone.name;
        return (
          firstWithPhone.whatsappNumber ||
          firstWithPhone.mobile ||
          firstWithPhone.phone ||
          firstWithPhone.alternatePhone
        );
      }
    }
    return null;
  },
};
