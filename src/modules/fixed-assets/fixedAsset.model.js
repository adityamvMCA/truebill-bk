const mongoose = require("mongoose");

const fixedAssetSchema = new mongoose.Schema(
  {
    tenantId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Tenant",
      required: true,
      index: true,
    },
    assetCode: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 160,
    },
    category: {
      type: String,
      enum: [
        "Computers & IT",
        "Plant & Machinery",
        "Furniture & Fixtures",
        "Vehicles",
        "Office Equipment",
        "Buildings",
        "Other",
      ],
      default: "Computers & IT",
    },
    purchaseDate: { type: Date, required: true },
    purchaseCostPaise: {
      type: Number,
      required: true,
      min: 100,
      validate: { validator: Number.isSafeInteger, message: "Invalid paise" },
    },
    salvageValuePaise: {
      type: Number,
      default: 0,
      min: 0,
      validate: { validator: Number.isSafeInteger, message: "Invalid paise" },
    },
    usefulLifeYears: { type: Number, default: 5, min: 1, max: 100 },
    depreciationMethod: {
      type: String,
      enum: ["SLM", "WDV"],
      default: "WDV",
    },
    depreciationRatePercent: {
      type: Number,
      default: 40,
      min: 0.1,
      max: 100,
    },
    accumulatedDepreciationPaise: { type: Number, default: 0, min: 0 },
    netBookValuePaise: { type: Number, required: true, min: 0 },
    lastDepreciationDate: { type: Date, default: null },
    serialNumber: { type: String, trim: true, default: "" },
    location: { type: String, trim: true, default: "" },
    linkedPurchaseBillNumber: { type: String, trim: true, default: "" },
    status: {
      type: String,
      enum: ["ACTIVE", "FULLY_DEPRECIATED", "DISPOSED"],
      default: "ACTIVE",
      index: true,
    },
    disposalDate: { type: Date, default: null },
    disposalAmountPaise: { type: Number, default: 0, min: 0 },
    notes: { type: String, trim: true, maxlength: 500, default: "" },
    history: {
      type: [
        new mongoose.Schema(
          {
            periodLabel: String,
            date: Date,
            amountPaise: Number,
            journalNumber: String,
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true },
);

fixedAssetSchema.index({ tenantId: 1, assetCode: 1 }, { unique: true });

module.exports =
  mongoose.models.FixedAsset ||
  mongoose.model("FixedAsset", fixedAssetSchema);
