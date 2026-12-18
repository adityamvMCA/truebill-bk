const mongoose = require("mongoose");

const appReleaseSchema = new mongoose.Schema(
  {
    platform: {
      type: String,
      enum: ["android", "web"],
      required: true,
      unique: true,
    },
    latestVersion: {
      type: String,
      required: true,
      trim: true,
    },
    minimumVersion: {
      type: String,
      default: "1.0.0",
      trim: true,
    },
    buildNumber: {
      type: Number,
      default: 0,
    },
    updateRequired: {
      type: Boolean,
      default: false,
    },
    downloadUrl: {
      type: String,
      default: "",
      trim: true,
    },
    fileName: {
      type: String,
      default: "",
      trim: true,
    },
    fileSizeBytes: {
      type: Number,
      default: 0,
    },
    releaseNotes: {
      type: String,
      default: "",
      trim: true,
    },
    publishedAt: {
      type: Date,
      default: Date.now,
    },
  },
  { timestamps: true },
);

module.exports =
  mongoose.models.AppRelease ||
  mongoose.model("AppRelease", appReleaseSchema);
