"use strict";

const express = require("express");
const verifyToken = require("../../middleware/authMiddleware");
const resolveTenant = require("../../middleware/tenantMiddleware");
const requirePermission = require("../../middleware/permissionMiddleware");
const service = require("./caShare.service");

const router = express.Router();

router.use(verifyToken, resolveTenant);

const canView = requirePermission("caShare.view");
const canSend = requirePermission("caShare.send");
const canManage = requirePermission("caShare.manage");

router.get("/overview", canView, async (req, res, next) => {
  try {
    const data = await service.getCaOverview({
      tenant: req.tenant,
      query: req.query,
    });
    return res.json({ success: true, data });
  } catch (err) {
    return next(err);
  }
});

router.get("/profiles", canView, async (req, res, next) => {
  try {
    const data = await service.listCaProfiles({ tenant: req.tenant });
    return res.json({ success: true, data });
  } catch (err) {
    return next(err);
  }
});

router.post("/profiles", canManage, async (req, res, next) => {
  try {
    const data = await service.saveCaProfile({
      tenant: req.tenant,
      user: req.user,
      payload: req.body || {},
    });
    return res.status(201).json({ success: true, message: "CA profile saved", data });
  } catch (err) {
    return next(err);
  }
});

router.put("/profiles/:id", canManage, async (req, res, next) => {
  try {
    const data = await service.saveCaProfile({
      tenant: req.tenant,
      user: req.user,
      id: req.params.id,
      payload: req.body || {},
    });
    return res.json({ success: true, message: "CA profile updated", data });
  } catch (err) {
    return next(err);
  }
});

router.delete("/profiles/:id", canManage, async (req, res, next) => {
  try {
    const data = await service.deleteCaProfile({
      tenant: req.tenant,
      id: req.params.id,
    });
    return res.json({ success: true, message: "CA profile removed", data });
  } catch (err) {
    return next(err);
  }
});

router.get("/links", canView, async (req, res, next) => {
  try {
    const data = await service.listCaShareLinks({ tenant: req.tenant });
    return res.json({ success: true, data });
  } catch (err) {
    return next(err);
  }
});

router.post("/links", canSend, async (req, res, next) => {
  try {
    const data = await service.createCaShareLink({
      tenant: req.tenant,
      user: req.user,
      payload: req.body || {},
    });
    return res.status(201).json({ success: true, message: "CA Portal link created", data });
  } catch (err) {
    return next(err);
  }
});

router.post("/links/:id/revoke", canManage, async (req, res, next) => {
  try {
    const data = await service.revokeCaShareLink({
      tenant: req.tenant,
      user: req.user,
      id: req.params.id,
    });
    return res.json({ success: true, message: "CA Portal link revoked", data });
  } catch (err) {
    return next(err);
  }
});

router.post("/export", canView, async (req, res, next) => {
  try {
    const artifact = await service.downloadCaExport({
      tenant: req.tenant,
      user: req.user,
      payload: req.body || {},
    });
    res.setHeader("Content-Type", artifact.mimeType);
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${artifact.fileName}"`,
    );
    return res.send(artifact.buffer);
  } catch (err) {
    return next(err);
  }
});

router.post("/send-email", canSend, async (req, res, next) => {
  try {
    const data = await service.sendCaEmail({
      tenant: req.tenant,
      user: req.user,
      payload: req.body || {},
    });
    return res.json({
      success: true,
      message: `CA data pack emailed to ${data.to}`,
      data,
    });
  } catch (err) {
    return next(err);
  }
});

router.post("/send-whatsapp", canSend, async (req, res, next) => {
  try {
    const data = await service.sendCaWhatsApp({
      tenant: req.tenant,
      user: req.user,
      payload: req.body || {},
    });
    return res.json({
      success: true,
      message:
        data.mode === "business"
          ? "Sent to CA via WhatsApp Business API"
          : "WhatsApp CA share link & message ready",
      data,
    });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
