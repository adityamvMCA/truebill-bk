"use strict";

const express = require("express");
const multer = require("multer");
const verifyToken = require("../middleware/authMiddleware");
const resolveTenant = require("../middleware/tenantMiddleware");
const dbBackupService = require("../services/backup/dbBackup.service");

const router = express.Router();

const uploadBackup = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 250 * 1024 * 1024 },
});

const requireTenantAdmin = (req, res, next) => {
  const user = req.user;
  if (!user) {
    return res.status(401).json({ success: false, message: "Authentication required" });
  }
  const isDev = user.platformRole === "developer";
  const isAdmin = String(user.role || "").toLowerCase() === "admin";
  if (!isDev && !isAdmin) {
    return res.status(403).json({
      success: false,
      message: "Company Admin access required to manage tenant database backups",
    });
  }
  return next();
};

router.use(verifyToken, resolveTenant, requireTenantAdmin);

const actorOf = (req) =>
  req.user?.email || req.user?.name || req.user?.userId || "admin";

router.get("/", async (req, res, next) => {
  try {
    const data = await dbBackupService.listTenantBackupsAndLogs({
      tenant: req.tenant,
    });
    return res.json({ success: true, data });
  } catch (err) {
    return next(err);
  }
});

router.post("/run", async (req, res, next) => {
  try {
    const code = req.tenant?.clientCode;
    const log = await dbBackupService.runTenantBackup({
      tenantCode: code,
      triggeredBy: `${actorOf(req)} (${code})`,
    });
    return res.json({
      success: true,
      message: `Backup created for ${code}: ${log.fileName}`,
      data: log,
    });
  } catch (err) {
    return next(err);
  }
});

router.post("/restore", async (req, res, next) => {
  try {
    const code = req.tenant?.clientCode;
    const { s3Key, dropExisting = false } = req.body || {};
    const log = await dbBackupService.restoreFromB2({
      s3Key,
      dropExisting: Boolean(dropExisting),
      tenantCode: code,
      triggeredBy: `${actorOf(req)} (${code})`,
    });
    return res.json({
      success: true,
      message: `Restored ${code} data from ${log.fileName}`,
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
      const code = req.tenant?.clientCode;
      const dropExisting =
        req.body?.dropExisting === true || req.body?.dropExisting === "true";
      const log = await dbBackupService.restoreFromBuffer({
        buffer: req.file.buffer,
        sourceLabel: req.file.originalname || "uploaded-backup.ejson.gz",
        dropExisting,
        tenantCode: code,
        triggeredBy: `${actorOf(req)} (${code})`,
      });
      return res.json({
        success: true,
        message: `Restored ${code} data from ${log.fileName}`,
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
    const cleanCode = String(req.tenant?.clientCode || "").trim().toUpperCase();
    const cfg = await dbBackupService.resolveBackupConfig();
    const allowedPrefix = `${cfg.keyPrefix}tenants/${cleanCode}/`;

    // Tenant admins can download ONLY their own tenant-scoped backups, never full-cluster dumps
    if (!s3Key || !s3Key.startsWith(allowedPrefix)) {
      return res.status(403).json({
        success: false,
        message: `You can only download ${cleanCode} tenant-specific backup files`,
      });
    }
    const { fileName, buffer } = await dbBackupService.downloadBackupFromB2(s3Key);
    res.setHeader("Content-Type", "application/gzip");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    return res.send(buffer);
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
