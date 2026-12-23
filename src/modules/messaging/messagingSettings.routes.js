const express = require("express");
const verifyToken = require("../../middleware/authMiddleware");
const resolveTenant = require("../../middleware/tenantMiddleware");
const requirePermission = require("../../middleware/permissionMiddleware");
const MessagingSettings = require("../../models/MessagingSettings");
const { encrypt } = require("../../services/documents/secretBox");
const { callGraph, httpError } = require("../../services/whatsapp.service");
const {
  WHATSAPP_MODULE_CATALOG,
  buildAllModuleRules,
  getDefaultTemplateName,
} = require("../../services/documents/whatsappModuleCatalog");

const router = express.Router();
router.use(verifyToken, resolveTenant);

const tid = (req) => req.tenant._id ?? req.tenant.id;
const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : d);

const formatSettingsResponse = (s) => {
  const { accessToken, ...whatsapp } = s?.whatsapp || {};
  const useDefaultNumber = Boolean(s?.useDefaultNumber || s?.provider === "truebill_default");
  return {
    ...(s || {}),
    mode: s?.mode || "manual",
    provider: useDefaultNumber ? "truebill_default" : s?.provider || "meta",
    businessNumber: s?.businessNumber || "",
    whatsappEnabled: s?.whatsappEnabled !== false,
    useDefaultNumber,
    whatsapp: { ...whatsapp, hasToken: Boolean(accessToken) },
    moduleRules: buildAllModuleRules(s),
    catalog: WHATSAPP_MODULE_CATALOG,
  };
};

/* The token is never sent to the browser, only whether one is saved */
router.get("/", async (req, res, next) => {
  try {
    const s = await MessagingSettings.findOne({ tenantId: tid(req) })
      .select("+whatsapp.accessToken")
      .lean();
    res.json({
      success: true,
      settings: formatSettingsResponse(s),
    });
  } catch (e) {
    next(e);
  }
});

router.put("/", requirePermission("share.settings.manage"), async (req, res, next) => {
  try {
    const b = req.body || {};
    const rates = {};
    for (const ch of ["whatsapp", "email"])
      for (const k of ["invoice", "reminder", "message"])
        rates[`rates.${ch}.${k}`] = num(b.rates?.[ch]?.[k], 0);

    const existingSettings = await MessagingSettings.findOne({ tenantId: tid(req) }).lean();
    const isDeveloper = req.user?.platformRole === "developer";
    const requestedDefault =
      typeof b.useDefaultNumber === "boolean"
        ? b.useDefaultNumber
        : b.provider === "truebill_default"
          ? true
          : b.provider && b.provider !== "truebill_default"
            ? false
            : null;

    const useDefaultNumber =
      isDeveloper && requestedDefault !== null
        ? requestedDefault
        : Boolean(existingSettings?.useDefaultNumber);

    const resolvedProvider = useDefaultNumber
      ? "truebill_default"
      : b.provider === "truebill_default"
        ? existingSettings?.provider && existingSettings.provider !== "truebill_default"
          ? existingSettings.provider
          : "meta"
        : String(b.provider || "meta");

    const $set = {
      mode: b.mode === "business" ? "business" : "manual",
      provider: resolvedProvider,
      businessNumber: String(b.businessNumber || ""),
      whatsappEnabled: b.whatsappEnabled !== false,
      useDefaultNumber,
      ...rates,
    };

    if (b.moduleRules && typeof b.moduleRules === "object") {
      for (const item of WHATSAPP_MODULE_CATALOG) {
        const incoming = b.moduleRules[item.key];
        if (!incoming || typeof incoming !== "object") continue;
        $set[`moduleRules.${item.key}`] = {
          enabled: incoming.enabled !== false,
          autoSend: Boolean(incoming.autoSend),
          templateName:
            String(incoming.templateName || "").trim() || getDefaultTemplateName(item.key),
          headerType: ["image", "document", "none"].includes(incoming.headerType)
            ? incoming.headerType
            : "image",
          language: String(incoming.language || "").trim() || "en",
        };
      }
    }

    if (!useDefaultNumber) {
      const phoneId = String(b.whatsapp?.phoneNumberId || "").trim();
      const token = String(b.whatsapp?.accessToken || "").trim();

      if (phoneId) $set["whatsapp.phoneNumberId"] = phoneId;

      if (token) {
        if (!phoneId) throw httpError("Phone Number ID is required with the access token");
        await callGraph(phoneId, {}, { token, phoneId });
        $set["whatsapp.accessToken"] = encrypt(token);
      }
    }

    const updated = await MessagingSettings.findOneAndUpdate(
      { tenantId: tid(req) },
      { $set },
      { upsert: true, new: true },
    )
      .select("+whatsapp.accessToken")
      .lean();

    res.json({ success: true, settings: formatSettingsResponse(updated) });
  } catch (e) {
    next(e);
  }
});

module.exports = router;
