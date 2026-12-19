const mongoose = require("mongoose");

const databaseBackupLogSchema = new mongoose.Schema(
  {
    backupType: {
      type: String,
      enum: ["AUTO_NIGHTLY", "MANUAL", "RESTORE"],
      required: true,
    },
    scope: {
      type: String,
      enum: ["FULL", "TENANT"],
      default: "FULL",
    },
    tenantCode: {
      type: String,
      default: "",
      index: true,
    },
    status: {
      type: String,
      enum: ["RUNNING", "SUCCESS", "FAILED"],
      default: "RUNNING",
      index: true,
    },
    fileName: { type: String, default: "" },
    bucketName: { type: String, default: "" },
    s3Key: { type: String, default: "" },
    endpoint: { type: String, default: "" },
    databasesCount: { type: Number, default: 0 },
    databaseNames: { type: [String], default: [] },
    collectionsCount: { type: Number, default: 0 },
    documentsCount: { type: Number, default: 0 },
    sizeBytes: { type: Number, default: 0 },
    durationMs: { type: Number, default: 0 },
    restoredFromKey: { type: String, default: "" },
    dropExisting: { type: Boolean, default: false },
    triggeredBy: { type: String, default: "scheduler" },
    dateKeyIST: { type: String, default: "", index: true },
    error: { type: String, default: "" },
    startedAt: { type: Date, default: Date.now },
    completedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

databaseBackupLogSchema.index({ createdAt: -1 });
databaseBackupLogSchema.index({ backupType: 1, status: 1, createdAt: -1 });

module.exports = mongoose.model("DatabaseBackupLog", databaseBackupLogSchema);
