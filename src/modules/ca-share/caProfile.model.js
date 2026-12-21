"use strict";

const mongoose = require("mongoose");

const caProfileSchema = new mongoose.Schema(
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
      maxlength: 120,
    },
    firmName: {
      type: String,
      trim: true,
      maxlength: 180,
      default: "",
    },
    email: {
      type: String,
      trim: true,
      lowercase: true,
      maxlength: 160,
      default: "",
    },
    phone: {
      type: String,
      trim: true,
      maxlength: 30,
      default: "",
    },
    icaiMembershipNo: {
      type: String,
      trim: true,
      uppercase: true,
      maxlength: 40,
      default: "",
    },
    gstin: {
      type: String,
      trim: true,
      uppercase: true,
      maxlength: 20,
      default: "",
    },
    shareFrequency: {
      type: String,
      enum: ["MANUAL", "MONTHLY", "QUARTERLY"],
      default: "MONTHLY",
    },
    autoSendEnabled: {
      type: Boolean,
      default: false,
    },
    autoSendDayOfMonth: {
      type: Number,
      min: 1,
      max: 28,
      default: 5,
    },
    autoSendSections: {
      type: [String],
      default: [
        "summary",
        "gstr1",
        "gstr3b",
        "salesInvoices",
        "salesReturns",
        "purchaseBills",
        "purchaseReturns",
        "expenses",
        "tds",
        "daybook",
        "trialBalance",
        "profitLoss",
        "balanceSheet",
        "bankCash",
      ],
    },
    defaultFormat: {
      type: String,
      enum: ["ZIP", "EXCEL", "TALLY_XML", "GSTR1_JSON"],
      default: "ZIP",
    },
    notes: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },
    isDefault: {
      type: Boolean,
      default: false,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    lastSharedAt: {
      type: Date,
      default: null,
    },
    lastAutoSentMonth: {
      type: String,
      default: "",
    },
    createdBy: {
      type: String,
      default: "",
    },
    updatedBy: {
      type: String,
      default: "",
    },
  },
  { timestamps: true },
);

caProfileSchema.index({ tenantId: 1, isActive: 1, isDefault: -1 });

module.exports = mongoose.model("CaProfile", caProfileSchema, "ca_profiles");
