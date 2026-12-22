const mongoose = require("mongoose");

const reminderConfigSchema = new mongoose.Schema(
  {
    tenantId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Tenant",
      required: true,
      unique: true,
    },
    upiId: { type: String, trim: true, default: "" },
    upiPayeeName: { type: String, trim: true, default: "" },
    autoEnabled: { type: Boolean, default: false },
    milestones: { type: [Number], default: [3, 7, 15, 30] },
    channels: { type: [String], default: ["EMAIL", "WHATSAPP"] },
    messageTemplate: {
      type: String,
      trim: true,
      default:
        "Dear {{customerName}}, Invoice {{invoiceNumber}} for {{amount}} is overdue by {{daysOverdue}} day(s). Please arrange payment at the earliest. {{upiText}}",
    },
    razorpay: {
      enabled: { type: Boolean, default: false },
      keyId: { type: String, trim: true, default: "" },
      keySecretEnc: { type: String, default: "" },
      webhookSecretEnc: { type: String, default: "" },
      defaultReceiptLedgerId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "AccountingLedger",
        default: null,
      },
    },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true },
);

const reminderLogSchema = new mongoose.Schema(
  {
    tenantId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Tenant",
      required: true,
      index: true,
    },
    invoiceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "SalesInvoice",
      required: true,
      index: true,
    },
    invoiceNumber: { type: String, trim: true, required: true },
    customerId: { type: mongoose.Schema.Types.ObjectId, ref: "Customer" },
    customerName: { type: String, trim: true, default: "" },
    channel: { type: String, enum: ["EMAIL", "WHATSAPP"], required: true },
    recipient: { type: String, trim: true, default: "" },
    amountPaise: { type: Number, required: true, min: 0 },
    daysOverdue: { type: Number, default: 0 },
    status: { type: String, enum: ["SENT", "FAILED", "SKIPPED"], required: true },
    errorMessage: { type: String, trim: true, default: "" },
    upiLink: { type: String, trim: true, default: "" },
    sentBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    sentAt: { type: Date, default: Date.now, index: true },
  },
  { timestamps: true },
);

reminderLogSchema.index({ tenantId: 1, invoiceId: 1, sentAt: -1 });

const PaymentReminderConfig =
  mongoose.models.PaymentReminderConfig ||
  mongoose.model("PaymentReminderConfig", reminderConfigSchema);

const PaymentReminderLog =
  mongoose.models.PaymentReminderLog ||
  mongoose.model("PaymentReminderLog", reminderLogSchema);

module.exports = { PaymentReminderConfig, PaymentReminderLog };
