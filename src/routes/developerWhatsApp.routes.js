"use strict";

const express = require("express");
const mongoose = require("mongoose");
const verifyToken = require("../middleware/authMiddleware");
const requirePlatformRole = require("../middleware/platformMiddleware");
const Tenant = require("../models/Tenant");
const MessagingSettings = require("../models/MessagingSettings");
const { syncTenantExternalClusterRegistry } = require("../tenancy/externalClusterSync");

const router = express.Router();
router.use(verifyToken, requirePlatformRole("developer"));

const getDefaultPlatformInfo = () => ({
  configured: Boolean(process.env.PHONE_NUMBER_ID && process.env.WHATSAPP_TOKEN),
  phoneNumberIdConfigured: Boolean(process.env.PHONE_NUMBER_ID),
  tokenConfigured: Boolean(process.env.WHATSAPP_TOKEN),
  defaultNumber:
    process.env.TRUEBILL_WHATSAPP_NUMBER ||
    process.env.DEFAULT_WHATSAPP_NUMBER ||
    process.env.WHATSAPP_DISPLAY_NUMBER ||
    "",
});

router.get("/tenants", async (req, res, next) => {
  try {
    const tenants = await Tenant.find({ isActive: { $ne: false } })
      .select("_id businessName clientCode phone status databaseTarget")
      .sort({ businessName: 1 })
      .lean();

    const tenantIds = tenants.map((t) => t._id);
    const settingsDocs = await MessagingSettings.find({
      tenantId: { $in: tenantIds },
    })
      .select("+whatsapp.accessToken")
      .lean();

    const settingsMap = new Map(settingsDocs.map((s) => [String(s.tenantId), s]));

    const items = tenants.map((t) => {
      const s = settingsMap.get(String(t._id));
      return {
        _id: t._id,
        businessName: t.businessName,
        clientCode: t.clientCode,
        phone: t.phone || "",
        status: t.status,
        mode: s?.mode || "manual",
        whatsappEnabled: s?.whatsappEnabled !== false,
        useDefaultNumber: Boolean(s?.useDefaultNumber),
        businessNumber: s?.businessNumber || "",
        hasOwnCredentials: Boolean(s?.whatsapp?.phoneNumberId && s?.whatsapp?.accessToken),
      };
    });

    return res.json({
      success: true,
      defaultPlatform: getDefaultPlatformInfo(),
      tenants: items,
    });
  } catch (err) {
    return next(err);
  }
});

router.put("/tenants/:tenantId", async (req, res, next) => {
  try {
    const { tenantId } = req.params;
    if (!mongoose.isObjectIdOrHexString(tenantId)) {
      return res.status(400).json({ success: false, message: "Invalid tenantId" });
    }

    const tenant = await Tenant.findOne({ _id: tenantId, isActive: { $ne: false } }).lean();
    if (!tenant) {
      return res.status(404).json({ success: false, message: "Tenant not found" });
    }

    const useDefaultNumber = Boolean(req.body?.useDefaultNumber);
    const defaultNum = getDefaultPlatformInfo().defaultNumber;

    const $set = {
      useDefaultNumber,
      ...(useDefaultNumber
        ? {
            mode: "business",
            provider: "truebill_default",
            whatsappEnabled: true,
            ...(defaultNum ? { businessNumber: defaultNum } : {}),
          }
        : {
            provider: "meta",
          }),
    };

    if (typeof req.body?.whatsappEnabled === "boolean") {
      $set.whatsappEnabled = req.body.whatsappEnabled;
    }

    const updated = await MessagingSettings.findOneAndUpdate(
      { tenantId: tenant._id },
      { $set },
      { upsert: true, new: true },
    )
      .select("+whatsapp.accessToken")
      .lean();

    if (tenant.databaseTarget === "EXTERNAL_ATLAS") {
      syncTenantExternalClusterRegistry(tenant._id).catch(() => {});
    }

    return res.json({
      success: true,
      message: useDefaultNumber
        ? `Enabled Default TrueBill WhatsApp number for ${tenant.businessName} (${tenant.clientCode || ""})`
        : `Disabled Default TrueBill WhatsApp number for ${tenant.businessName}`,
      tenant: {
        _id: tenant._id,
        businessName: tenant.businessName,
        clientCode: tenant.clientCode,
        mode: updated.mode,
        whatsappEnabled: updated.whatsappEnabled !== false,
        useDefaultNumber: Boolean(updated.useDefaultNumber),
        businessNumber: updated.businessNumber || "",
        hasOwnCredentials: Boolean(updated?.whatsapp?.phoneNumberId && updated?.whatsapp?.accessToken),
      },
    });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
