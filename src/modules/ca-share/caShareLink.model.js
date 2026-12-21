"use strict";

const mongoose = require("mongoose");

const caShareLinkSchema = new mongoose.Schema(
  {
    tenantId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Tenant",
      required: true,
      index: true,
    },
    caProfileId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CaProfile",
      default: null,
    },
    caName: {
      type: String,
      trim: true,
      maxlength: 120,
      default: "Chartered Accountant",
    },
    caEmail: {
      type: String,
      trim: true,
      lowercase: true,
      default: "",
    },
    caPhone: {
      type: String,
      trim: true,
      default: "",
    },
    title: {
      type: String,
      trim: true,
      maxlength: 160,
      default: "CA Accounting & GST Pack",
    },
    periodPreset: {
      type: String,
      trim: true,
      default: "custom",
    },
    fromDate: {
      type: String,
      required: true,
    },
    toDate: {
      type: String,
      required: true,
    },
    sections: {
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
    hasPin: {
      type: Boolean,
      default: false,
    },
    pinHash: {
      type: String,
      select: false,
      default: "",
    },
    expiresAt: {
      type: Date,
      required: true,
      index: true,
    },
    revokedAt: {
      type: Date,
      default: null,
    },
    revokedBy: {
      type: String,
      default: "",
    },
    accessCount: {
      type: Number,
      default: 0,
    },
    lastAccessedAt: {
      type: Date,
      default: null,
    },
    lastAccessedIp: {
      type: String,
      default: "",
    },
    token: {
      type: String,
      default: "",
    },
    createdBy: {
      type: String,
      default: "",
    },
  },
  { timestamps: true },
);

caShareLinkSchema.index({ tenantId: 1, createdAt: -1 });

module.exports = mongoose.model("CaShareLink", caShareLinkSchema, "ca_share_links");
