"use strict";

const mongoose = require("mongoose");

const caShareLogSchema = new mongoose.Schema(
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
    shareLinkId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CaShareLink",
      default: null,
    },
    caName: {
      type: String,
      trim: true,
      default: "",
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
    channel: {
      type: String,
      enum: [
        "DOWNLOAD_EXCEL",
        "DOWNLOAD_ZIP",
        "DOWNLOAD_GSTR1_JSON",
        "DOWNLOAD_TALLY_XML",
        "EMAIL",
        "WHATSAPP",
        "PORTAL_LINK",
        "AUTO_MONTHLY",
      ],
      required: true,
    },
    format: {
      type: String,
      enum: ["EXCEL", "ZIP", "GSTR1_JSON", "TALLY_XML", "PORTAL"],
      default: "ZIP",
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
      default: [],
    },
    status: {
      type: String,
      enum: ["SUCCESS", "FAILED"],
      default: "SUCCESS",
    },
    errorMessage: {
      type: String,
      default: "",
    },
    summarySnapshot: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    sharedBy: {
      type: String,
      default: "",
    },
    sharedAt: {
      type: Date,
      default: Date.now,
    },
  },
  { timestamps: true },
);

caShareLogSchema.index({ tenantId: 1, sharedAt: -1 });

module.exports = mongoose.model("CaShareLog", caShareLogSchema, "ca_share_logs");
