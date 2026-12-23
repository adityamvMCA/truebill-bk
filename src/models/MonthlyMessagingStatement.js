const mongoose = require("mongoose");

const breakdownItemSchema = new mongoose.Schema(
  {
    channel: { type: String, enum: ["whatsapp", "email"], required: true },
    kind: { type: String, enum: ["invoice", "reminder", "message"], required: true },
    count: { type: Number, default: 0 },
    costPaise: { type: Number, default: 0 },
  },
  { _id: false },
);

const monthlyMessagingStatementSchema = new mongoose.Schema(
  {
    tenantId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Tenant",
      required: true,
      index: true,
    },
    month: {
      type: String, // "YYYY-MM" in IST
      required: true,
    },
    label: {
      type: String, // e.g. "Nov 2026"
      default: "",
    },
    periodStart: {
      type: Date,
      required: true,
    },
    periodEnd: {
      type: Date,
      required: true,
    },
    totalSent: {
      type: Number,
      default: 0,
    },
    whatsappCount: {
      type: Number,
      default: 0,
    },
    emailCount: {
      type: Number,
      default: 0,
    },
    failedCount: {
      type: Number,
      default: 0,
    },
    businessCount: {
      type: Number,
      default: 0,
    },
    manualCount: {
      type: Number,
      default: 0,
    },
    totalCostPaise: {
      type: Number,
      default: 0,
    },
    unbilledCostPaise: {
      type: Number,
      default: 0,
    },
    billedCostPaise: {
      type: Number,
      default: 0,
    },
    breakdown: {
      type: [breakdownItemSchema],
      default: [],
    },
    status: {
      type: String,
      enum: ["accruing", "ready_for_billing", "paid"],
      default: "accruing",
      index: true,
    },
    collectedAt: {
      type: Date,
      default: null,
    },
    paymentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "SubscriptionPayment",
      default: null,
    },
    paidAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true },
);

monthlyMessagingStatementSchema.index(
  { tenantId: 1, month: 1 },
  { unique: true },
);

module.exports =
  mongoose.models.MonthlyMessagingStatement ||
  mongoose.model("MonthlyMessagingStatement", monthlyMessagingStatementSchema);
