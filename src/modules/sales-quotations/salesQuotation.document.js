const mongoose = require("mongoose");
const { buildDocHandler } = require("../../services/documents/documentHelpers");

module.exports = buildDocHandler({
  docType: "salesQuotation",
  printKind: "salesQuotation",
  permission: "salesQuotation.view",
  modelKey: "SalesQuotation",
  numberField: "quotationNumber",
  partyKind: "customer",
  dateField: "quotationDate",
  filenamePrefix: "Quotation",
  notFoundMessage: "Sales quotation not found",
  cancelledMessage: "Cancelled quotations cannot be shared",
  customLoad: async ({ Model, tenantId, ref }) => {
    const raw = String(ref || "").trim();
    if (mongoose.Types.ObjectId.isValid(raw)) {
      const byId = await Model.findOne({ _id: raw, tenantId, isDeleted: { $ne: true } }).lean();
      if (byId) return byId;
    }
    const revMatch = raw.match(/^(.+?)\s*\/\s*R(\d+)$/i);
    if (revMatch) {
      return Model.findOne({
        tenantId,
        quotationNumber: revMatch[1].trim().toUpperCase(),
        revision: Number(revMatch[2]),
        isDeleted: { $ne: true },
      }).lean();
    }
    return Model.findOne({
      tenantId,
      quotationNumber: raw.toUpperCase(),
      isDeleted: { $ne: true },
    })
      .sort({ revision: -1 })
      .lean();
  },
});
