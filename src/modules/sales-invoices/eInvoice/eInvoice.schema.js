const mongoose = require("mongoose");

const { Schema } = mongoose;

const eInvoiceHistorySchema = new Schema(
  {
    type: {
      type: String,
      enum: ["GENERATED", "CANCELLED"],
      required: true,
    },
    at: { type: Date, required: true },
    by: { type: Schema.Types.ObjectId, ref: "User", required: true },
    data: { type: Schema.Types.Mixed, default: null },
  },
  { _id: false },
);

const eInvoiceSchema = new Schema(
  {
    status: {
      type: String,
      enum: ["NOT_GENERATED", "GENERATED", "CANCELLED"],
      default: "NOT_GENERATED",
    },
    source: {
      type: String,
      enum: ["MANUAL", "GSP"],
      default: "MANUAL",
    },
    irn: {
      type: String,
      trim: true,
      maxlength: 64,
      default: null,
    },
    ackNumber: {
      type: String,
      trim: true,
      maxlength: 30,
      default: null,
    },
    ackDate: { type: Date, default: null },
    signedQrCode: {
      type: String,
      trim: true,
      maxlength: 4000,
      default: null,
    },
    cancelReason: {
      type: String,
      trim: true,
      maxlength: 200,
      default: null,
    },
    cancelRemarks: {
      type: String,
      trim: true,
      maxlength: 500,
      default: null,
    },
    generatedAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },
    history: { type: [eInvoiceHistorySchema], default: [] },
  },
  { _id: false },
);

module.exports = { eInvoiceSchema };
