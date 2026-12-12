const mongoose = require("mongoose");

const recurringItemSchema = new mongoose.Schema(
  {
    productId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Product",
      required: true,
    },
    productName: { type: String, trim: true, default: "" },
    quantity: { type: Number, required: true, min: 0.001 },
    unitRate: { type: Number, required: true, min: 0 },
    discountPercent: { type: Number, default: 0, min: 0, max: 100 },
    gstRate: { type: Number, default: 0, enum: [0, 3, 5, 12, 18, 28] },
  },
  { _id: false },
);

const recurringInvoiceSchema = new mongoose.Schema(
  {
    tenantId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Tenant",
      required: true,
      index: true,
    },
    profileName: {
      type: String,
      required: true,
      trim: true,
      maxlength: 160,
    },
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      required: true,
    },
    customerName: {
      type: String,
      required: true,
      trim: true,
    },
    customerCode: {
      type: String,
      trim: true,
      default: "",
    },
    frequency: {
      type: String,
      enum: ["WEEKLY", "MONTHLY", "QUARTERLY", "YEARLY"],
      default: "MONTHLY",
      required: true,
    },
    startDate: { type: Date, required: true },
    nextRunDate: { type: Date, required: true, index: true },
    endDate: { type: Date, default: null },
    paymentTerms: {
      type: String,
      trim: true,
      maxlength: 100,
      default: "Due on Receipt",
    },
    taxMode: {
      type: String,
      enum: ["NONE", "INTRA_STATE", "INTER_STATE"],
      default: "INTRA_STATE",
    },
    updateStock: { type: Boolean, default: false },
    autoPost: { type: Boolean, default: false },
    status: {
      type: String,
      enum: ["ACTIVE", "PAUSED", "COMPLETED"],
      default: "ACTIVE",
      index: true,
    },
    items: {
      type: [recurringItemSchema],
      required: true,
      validate: {
        validator: (arr) => Array.isArray(arr) && arr.length >= 1 && arr.length <= 200,
        message: "At least one item is required",
      },
    },
    notes: { type: String, trim: true, maxlength: 1000, default: null },
    lastGeneratedAt: { type: Date, default: null },
    lastInvoiceNumber: { type: String, default: null },
    generatedCount: { type: Number, default: 0 },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    isDeleted: { type: Boolean, default: false, index: true },
  },
  { timestamps: true },
);

module.exports = mongoose.model("RecurringInvoice", recurringInvoiceSchema);
