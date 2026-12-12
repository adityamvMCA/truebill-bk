const mongoose = require("mongoose");

const paiseField = (defaultVal = 0) => ({
  type: Number,
  default: defaultVal,
  min: 0,
  validate: {
    validator: Number.isSafeInteger,
    message: "Amount must be a non-negative safe integer in paise",
  },
});

const counterShiftSchema = new mongoose.Schema(
  {
    tenantId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Tenant",
      required: true,
      index: true,
    },
    shiftNumber: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
    },
    cashierUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    cashierName: {
      type: String,
      trim: true,
      default: null,
    },
    warehouseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Warehouse",
      default: null,
    },
    status: {
      type: String,
      enum: ["OPEN", "CLOSED"],
      default: "OPEN",
      index: true,
    },
    openedAt: {
      type: Date,
      required: true,
      default: Date.now,
    },
    closedAt: {
      type: Date,
      default: null,
    },
    openingCashPaise: paiseField(0),
    closingDeclaredCashPaise: {
      type: Number,
      default: null,
      min: 0,
    },
    expectedCashPaise: paiseField(0),
    variancePaise: {
      type: Number,
      default: 0,
    },
    summary: {
      totalBills: { type: Number, default: 0 },
      grossSalesPaise: paiseField(0),
      taxTotalPaise: paiseField(0),
      cashPaise: paiseField(0),
      upiPaise: paiseField(0),
      cardPaise: paiseField(0),
      bankTransferPaise: paiseField(0),
      creditOutstandingPaise: paiseField(0),
    },
    notes: {
      type: String,
      trim: true,
      maxlength: 1000,
      default: null,
    },
  },
  { timestamps: true },
);

counterShiftSchema.index({ tenantId: 1, shiftNumber: 1 }, { unique: true });
counterShiftSchema.index({ tenantId: 1, status: 1, openedAt: -1 });

module.exports = mongoose.model("CounterShift", counterShiftSchema);
