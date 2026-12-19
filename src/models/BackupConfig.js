const mongoose = require("mongoose");

const backupConfigSchema = new mongoose.Schema(
  {
    key: { type: String, default: "default", unique: true },
    enabled: { type: Boolean, default: true },
    scheduleHourIST: { type: Number, default: 2, min: 0, max: 23 },
    scheduleMinuteIST: { type: Number, default: 0, min: 0, max: 59 },
    retentionDays: { type: Number, default: 30, min: 1, max: 3650 },
    endpoint: {
      type: String,
      trim: true,
      default: "https://s3.us-east-005.backblazeb2.com",
    },
    region: { type: String, trim: true, default: "us-east-005" },
    bucketName: { type: String, trim: true, default: "TrustIQbackup" },
    keyPrefix: { type: String, trim: true, default: "mongo-backups/" },
    accessKeyId: { type: String, trim: true, default: "" },
    secretAccessKeyEncrypted: { type: String, select: false, default: "" },
    updatedBy: { type: String, default: "" },
  },
  { timestamps: true },
);

module.exports = mongoose.model("BackupConfig", backupConfigSchema);
