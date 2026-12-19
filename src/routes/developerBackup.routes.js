"use strict";

const express = require("express");
const multer = require("multer");
const verifyToken = require("../middleware/authMiddleware");
const requirePlatformRole = require("../middleware/platformMiddleware");
const dbBackupService = require("../services/backup/dbBackup.service");

const router = express.Router();

const uploadBackup = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 250 * 1024 * 1024 },
});

router.use(verifyToken, requirePlatformRole("developer"));

const actorOf = (req) =>
  req.user?.email || req.user?.name || req.user?.userId || "developer";

router.get("/", async (req, res, next) => {
  try {
    const data = await dbBackupService.listBackupsAndLogs();
    return res.json({ success: true, data });
  } catch (err) {
    return next(err);
  }
});

router.put("/config", async (req, res, next) => {
  try {
    const config = await dbBackupService.saveBackupConfig(
      req.body || {},
      actorOf(req),
    );
    return res.json({ success: true, message: "Backup configuration saved", data: config });
  } catch (err) {
    return next(err);
  }
});

router.post("/test", async (req, res, next) => {
  try {
    const result = await dbBackupService.testBackupConnection(req.body || {});
    return res.json({
      success: true,
      message: `Connected to Backblaze B2 bucket "${result.bucketName}"`,
      data: result,
    });
  } catch (err) {
    return next(err);
  }
});

router.post("/run", async (req, res, next) => {
  try {
    const tenantCode = String(req.body?.tenantCode || "").trim().toUpperCase();
    const log = tenantCode
      ? await dbBackupService.runTenantBackup({
          tenantCode,
          triggeredBy: actorOf(req),
        })
      : await dbBackupService.runFullBackup({
          backupType: "MANUAL",
          triggeredBy: actorOf(req),
        });
    return res.json({
      success: true,
      message: `Backup uploaded: ${log.fileName}`,
      data: log,
    });
  } catch (err) {
    return next(err);
  }
});

router.post("/restore", async (req, res, next) => {
  try {
    const {
      s3Key,
      dropExisting = false,
      targetDatabases = null,
      tenantCode = "",
    } = req.body || {};
    const log = await dbBackupService.restoreFromB2({
      s3Key,
      dropExisting: Boolean(dropExisting),
      targetDatabases,
      tenantCode,
      triggeredBy: actorOf(req),
    });
    return res.json({
      success: true,
      message: tenantCode
        ? `Restored tenant ${String(tenantCode).toUpperCase()} from ${log.fileName}`
        : `Database restored from ${log.fileName}`,
      data: log,
    });
  } catch (err) {
    return next(err);
  }
});

router.post(
  "/restore-upload",
  uploadBackup.single("backup"),
  async (req, res, next) => {
    try {
      if (!req.file?.buffer) {
        return res.status(400).json({
          success: false,
          message: "Please select a .ejson.gz or .json backup file to restore",
        });
      }
      const dropExisting =
        req.body?.dropExisting === true || req.body?.dropExisting === "true";
      const tenantCode = String(req.body?.tenantCode || "").trim().toUpperCase();
      const log = await dbBackupService.restoreFromBuffer({
        buffer: req.file.buffer,
        sourceLabel: req.file.originalname || "uploaded-backup.ejson.gz",
        dropExisting,
        tenantCode,
        triggeredBy: actorOf(req),
      });
      return res.json({
        success: true,
        message: tenantCode
          ? `Restored tenant ${tenantCode} from ${log.fileName}`
          : `Database restored from uploaded file ${log.fileName}`,
        data: log,
      });
    } catch (err) {
      return next(err);
    }
  },
);

router.get("/download", async (req, res, next) => {
  try {
    const s3Key = String(req.query?.key || "").trim();
    if (!s3Key) {
      return res.status(400).json({ success: false, message: "Backup key is required" });
    }
    const { fileName, buffer } = await dbBackupService.downloadBackupFromB2(s3Key);
    res.setHeader("Content-Type", "application/gzip");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    return res.send(buffer);
  } catch (err) {
    return next(err);
  }
});

router.delete("/object", async (req, res, next) => {
  try {
    const s3Key = String(req.query?.key || req.body?.s3Key || "").trim();
    if (!s3Key) {
      return res.status(400).json({ success: false, message: "Backup key is required" });
    }
    const result = await dbBackupService.deleteBackupFromB2(s3Key);
    return res.json({ success: true, message: "Backup deleted from Backblaze B2", data: result });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
