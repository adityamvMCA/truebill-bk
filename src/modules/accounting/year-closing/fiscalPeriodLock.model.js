const mongoose = require("mongoose");

const fiscalPeriodLockSchema = new mongoose.Schema(
  {
    tenantId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Tenant",
      required: true,
      index: true,
    },
    fiscalYear: {
      type: String,
      required: true,
      trim: true,
      maxlength: 30,
    },
    startDate: { type: Date, required: true },
    endDate: { type: Date, required: true },
    isClosed: { type: Boolean, default: true },
    closedAt: { type: Date, default: Date.now },
    closedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    retainedEarningsLedgerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingLedger",
      default: null,
    },
    closingJournalNumber: { type: String, trim: true, default: "" },
    totalIncomePaise: { type: Number, default: 0 },
    totalExpensePaise: { type: Number, default: 0 },
    netProfitOrLossPaise: { type: Number, default: 0 },
    notes: { type: String, trim: true, maxlength: 500, default: "" },
  },
  { timestamps: true },
);

fiscalPeriodLockSchema.index({ tenantId: 1, fiscalYear: 1 }, { unique: true });

module.exports =
  mongoose.models.FiscalPeriodLock ||
  mongoose.model("FiscalPeriodLock", fiscalPeriodLockSchema);
