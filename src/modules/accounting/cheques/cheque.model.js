const mongoose = require("mongoose");

const chequeRecordSchema = new mongoose.Schema(
  {
    tenantId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Tenant",
      required: true,
      index: true,
    },
    chequeType: {
      type: String,
      enum: ["RECEIVED", "ISSUED"],
      required: true,
      index: true,
    },
    chequeNumber: {
      type: String,
      required: true,
      trim: true,
      maxlength: 40,
    },
    chequeDate: {
      type: Date,
      required: true,
      index: true,
    },
    receivedOrIssuedDate: {
      type: Date,
      default: Date.now,
    },
    bankName: {
      type: String,
      trim: true,
      maxlength: 140,
      default: "",
    },
    branchName: {
      type: String,
      trim: true,
      maxlength: 140,
      default: "",
    },
    bankAccountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Bank",
      default: null,
    },
    partyType: {
      type: String,
      enum: ["CUSTOMER", "SUPPLIER"],
      required: true,
    },
    partyId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
    },
    partyName: {
      type: String,
      required: true,
      trim: true,
    },
    partyLedgerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingLedger",
      default: null,
    },
    amountPaise: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isSafeInteger,
        message: "amountPaise must be a positive integer",
      },
    },
    status: {
      type: String,
      enum: ["PENDING", "DEPOSITED", "CLEARED", "BOUNCED", "CANCELLED"],
      default: "PENDING",
      index: true,
    },
    depositedDate: { type: Date, default: null },
    clearedDate: { type: Date, default: null },
    bouncedDate: { type: Date, default: null },
    bounceReason: { type: String, trim: true, maxlength: 300, default: "" },
    bounceChargesPaise: { type: Number, default: 0, min: 0 },
    journalVoucherNumber: { type: String, trim: true, default: "" },
    linkedDocNumber: { type: String, trim: true, maxlength: 60, default: "" },
    notes: { type: String, trim: true, maxlength: 500, default: "" },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true },
);

chequeRecordSchema.index({ tenantId: 1, chequeNumber: 1, chequeType: 1 });
chequeRecordSchema.index({ tenantId: 1, status: 1, chequeDate: 1 });

module.exports =
  mongoose.models.ChequeRecord ||
  mongoose.model("ChequeRecord", chequeRecordSchema);
