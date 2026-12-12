const mongoose = require("mongoose");

const budgetSchema = new mongoose.Schema(
  {
    tenantId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Tenant",
      required: true,
      index: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 140,
    },
    fiscalYear: {
      type: String,
      trim: true,
      default: "2026-27",
      maxlength: 20,
    },
    periodType: {
      type: String,
      enum: ["MONTHLY", "QUARTERLY", "YEARLY"],
      default: "MONTHLY",
    },
    startDate: { type: Date, required: true, index: true },
    endDate: { type: Date, required: true, index: true },
    ledgerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingLedger",
      default: null,
    },
    ledgerCode: { type: String, trim: true, uppercase: true, default: "" },
    ledgerName: { type: String, trim: true, default: "All Expense Ledgers" },
    allocatedAmountPaise: {
      type: Number,
      required: true,
      min: 100,
      validate: {
        validator: Number.isSafeInteger,
        message: "allocatedAmountPaise must be a safe integer",
      },
    },
    alertThresholdPercent: {
      type: Number,
      default: 80,
      min: 10,
      max: 100,
    },
    blockOnExceed: { type: Boolean, default: false },
    status: {
      type: String,
      enum: ["ACTIVE", "ARCHIVED"],
      default: "ACTIVE",
      index: true,
    },
    notes: { type: String, trim: true, maxlength: 500, default: "" },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true },
);

budgetSchema.index({ tenantId: 1, status: 1, startDate: 1 });

module.exports =
  mongoose.models.Budget || mongoose.model("Budget", budgetSchema);
