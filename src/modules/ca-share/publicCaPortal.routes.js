"use strict";

const express = require("express");
const service = require("./caShare.service");

const router = express.Router();

const clientIpOf = (req) =>
  req.headers["cf-connecting-ip"] ||
  String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() ||
  req.ip ||
  "";

router.get("/:token", async (req, res, next) => {
  try {
    const unlockToken = req.headers["x-ca-unlock"] || req.query.unlock || "";
    const pin = req.headers["x-ca-pin"] || req.query.pin || "";
    const payload = await service.getPublicPortalPayload({
      token: req.params.token,
      unlockToken,
      pin,
      clientIp: clientIpOf(req),
    });
    res.set("Cache-Control", "no-store");
    res.set("X-Robots-Tag", "noindex");
    return res.json({ success: true, ...payload });
  } catch (err) {
    return next(err);
  }
});

router.post("/:token/unlock", async (req, res, next) => {
  try {
    const pin = String(req.body?.pin || "").trim();
    const payload = await service.getPublicPortalPayload({
      token: req.params.token,
      pin,
      clientIp: clientIpOf(req),
    });
    if (payload.requiresPin) {
      return res.status(401).json({
        success: false,
        message: "Incorrect PIN. Please check with the business owner.",
      });
    }
    res.set("Cache-Control", "no-store");
    res.set("X-Robots-Tag", "noindex");
    return res.json({ success: true, ...payload });
  } catch (err) {
    return next(err);
  }
});

router.get("/:token/download", async (req, res, next) => {
  try {
    const unlockToken = req.headers["x-ca-unlock"] || req.query.unlock || "";
    const pin = req.headers["x-ca-pin"] || req.query.pin || "";
    const format = String(req.query.format || "ZIP").toUpperCase();

    const artifact = await service.downloadPublicPortalExport({
      token: req.params.token,
      unlockToken,
      pin,
      format,
      clientIp: clientIpOf(req),
    });

    res.set("Cache-Control", "no-store");
    res.set("X-Robots-Tag", "noindex");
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

module.exports = router;
