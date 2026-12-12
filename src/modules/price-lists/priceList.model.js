const mongoose = require("mongoose");

const priceListItemSchema = new mongoose.Schema(
  {
    productId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Product",
      required: true,
    },
    productCode: { type: String, trim: true, uppercase: true, default: "" },
    productName: { type: String, trim: true, default: "" },
    customRate: { type: Number, default: null, min: 0 },
    discountPercent: { type: Number, default: 0, min: 0, max: 100 },
  },
  { _id: false },
);

const priceListSchema = new mongoose.Schema(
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
      maxlength: 100,
    },
    description: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },
    defaultDiscountPercent: {
      type: Number,
      default: 0,
      min: 0,
      max: 100,
    },
    markupPercent: {
      type: Number,
      default: 0,
      min: -90,
      max: 500,
    },
    isDefault: {
      type: Boolean,
      default: false,
    },
    status: {
      type: String,
      enum: ["ACTIVE", "INACTIVE"],
      default: "ACTIVE",
      index: true,
    },
    items: {
      type: [priceListItemSchema],
      default: [],
    },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true },
);

priceListSchema.index({ tenantId: 1, name: 1 }, { unique: true });

module.exports =
  mongoose.models.PriceList || mongoose.model("PriceList", priceListSchema);
