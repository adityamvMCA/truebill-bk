"use strict";

const mongoose = require("mongoose");
const Tenant = require("../../models/Tenant");
const MessagingSettings = require("../../models/MessagingSettings");
const MessageLog = require("../../models/MessageLog");
const {
  resolveMessageCostPaise,
  getIstMonthKey,
} = require("../../services/messaging/messagingBilling.service");
const {
  getReadyTenantConnection,
  ensureTenantConnection,
} = require("../../tenancy/tenantConnectionManager");
const { getTenantAccountingModels } = require("../../tenancy/tenantAccountingModels");
const { sendMail } = require("../../services/mailer");
const whatsapp = require("../../services/whatsapp.service");
const { decrypt } = require("../../services/documents/secretBox");
const {
  ALL_CA_SECTIONS,
  SECTION_LABELS,
  extractCaDataset,
  parseDateRange,
  normalizeSections,
} = require("./caDataExtractor.service");
const { exportCaArtifact } = require("./caExportBuilder.service");
const {
  createCaPortalToken,
  verifyCaPortalToken,
  hashPin,
  verifyPin,
  createUnlockProof,
  verifyUnlockProof,
} = require("./caPortalToken");

const frontendBaseUrl = () =>
  String(process.env.FRONTEND_URL || "https://truebill.trustiqtech.com").replace(/\/+$/, "");

const getModelsForTenant = (tenant) => {
  const connection = getReadyTenantConnection(tenant);
  return getTenantAccountingModels(connection);
};

const actorString = (user) =>
  user?.email || user?.name || String(user?.userId || "user");

const sanitizeProfile = (doc) => ({
  _id: doc._id,
  name: doc.name,
  firmName: doc.firmName || "",
  email: doc.email || "",
  phone: doc.phone || "",
  icaiMembershipNo: doc.icaiMembershipNo || "",
  gstin: doc.gstin || "",
  shareFrequency: doc.shareFrequency || "MONTHLY",
  autoSendEnabled: Boolean(doc.autoSendEnabled),
  autoSendDayOfMonth: Number(doc.autoSendDayOfMonth) || 5,
  autoSendSections: Array.isArray(doc.autoSendSections)
    ? doc.autoSendSections
    : ALL_CA_SECTIONS,
  defaultFormat: doc.defaultFormat || "ZIP",
  notes: doc.notes || "",
  isDefault: Boolean(doc.isDefault),
  isActive: doc.isActive !== false,
  lastSharedAt: doc.lastSharedAt || null,
  lastAutoSentMonth: doc.lastAutoSentMonth || "",
  createdAt: doc.createdAt,
});

const sanitizeLink = (doc) => ({
  _id: doc._id,
  caProfileId: doc.caProfileId || null,
  caName: doc.caName || "Chartered Accountant",
  caEmail: doc.caEmail || "",
  caPhone: doc.caPhone || "",
  title: doc.title || "CA Accounting & GST Pack",
  periodPreset: doc.periodPreset || "custom",
  fromDate: doc.fromDate,
  toDate: doc.toDate,
  sections: doc.sections || ALL_CA_SECTIONS,
  hasPin: Boolean(doc.hasPin),
  expiresAt: doc.expiresAt,
  revokedAt: doc.revokedAt || null,
  accessCount: Number(doc.accessCount || 0),
  lastAccessedAt: doc.lastAccessedAt || null,
  portalUrl: doc.token ? `${frontendBaseUrl()}/ca-portal/${doc.token}` : "",
  token: doc.token || "",
  createdBy: doc.createdBy || "",
  createdAt: doc.createdAt,
  isExpired: doc.expiresAt ? new Date(doc.expiresAt).getTime() < Date.now() : false,
  isRevoked: Boolean(doc.revokedAt),
});

const listCaProfiles = async ({ tenant }) => {
  const { CaProfile } = getModelsForTenant(tenant);
  const rows = await CaProfile.find({ tenantId: tenant._id, isActive: { $ne: false } })
    .sort({ isDefault: -1, createdAt: -1 })
    .lean();
  return rows.map(sanitizeProfile);
};

const saveCaProfile = async ({ tenant, user, id = null, payload = {} }) => {
  const { CaProfile } = getModelsForTenant(tenant);
  const name = String(payload.name || "").trim();
  if (!name) {
    const err = new Error("CA Name is required");
    err.statusCode = 400;
    throw err;
  }

  const isDefault = Boolean(payload.isDefault);
  if (isDefault) {
    await CaProfile.updateMany({ tenantId: tenant._id }, { $set: { isDefault: false } });
  }

  const fields = {
    name,
    firmName: String(payload.firmName || "").trim(),
    email: String(payload.email || "").trim().toLowerCase(),
    phone: String(payload.phone || "").trim(),
    icaiMembershipNo: String(payload.icaiMembershipNo || "").trim().toUpperCase(),
    gstin: String(payload.gstin || "").trim().toUpperCase(),
    shareFrequency: ["MANUAL", "MONTHLY", "QUARTERLY"].includes(payload.shareFrequency)
      ? payload.shareFrequency
      : "MONTHLY",
    autoSendEnabled: Boolean(payload.autoSendEnabled),
    autoSendDayOfMonth: Math.min(28, Math.max(1, Number(payload.autoSendDayOfMonth) || 5)),
    autoSendSections: normalizeSections(payload.autoSendSections),
    defaultFormat: ["ZIP", "EXCEL", "TALLY_XML", "GSTR1_JSON"].includes(payload.defaultFormat)
      ? payload.defaultFormat
      : "ZIP",
    notes: String(payload.notes || "").trim(),
    isDefault,
    updatedBy: actorString(user),
  };

  if (id && mongoose.isObjectIdOrHexString(id)) {
    const updated = await CaProfile.findOneAndUpdate(
      { _id: id, tenantId: tenant._id },
      { $set: fields },
      { new: true },
    ).lean();
    if (!updated) {
      const err = new Error("CA profile not found");
      err.statusCode = 404;
      throw err;
    }
    return sanitizeProfile(updated);
  }

  const count = await CaProfile.countDocuments({ tenantId: tenant._id, isActive: { $ne: false } });
  const created = await CaProfile.create({
    tenantId: tenant._id,
    ...fields,
    isDefault: isDefault || count === 0,
    isActive: true,
    createdBy: actorString(user),
  });
  return sanitizeProfile(created.toObject());
};

const deleteCaProfile = async ({ tenant, id }) => {
  const { CaProfile } = getModelsForTenant(tenant);
  const deleted = await CaProfile.findOneAndUpdate(
    { _id: id, tenantId: tenant._id },
    { $set: { isActive: false, isDefault: false } },
    { new: true },
  ).lean();
  if (!deleted) {
    const err = new Error("CA profile not found");
    err.statusCode = 404;
    throw err;
  }
  return { deleted: true };
};

const createCaShareLink = async ({ tenant, user, payload = {}, skipLog = false }) => {
  const { CaShareLink, CaProfile, CaShareLog } = getModelsForTenant(tenant);
  const { fromDate, toDate } = parseDateRange(payload.fromDate, payload.toDate);
  const sections = normalizeSections(payload.sections);
  const expiryDays = Math.min(365, Math.max(1, Number(payload.expiryDays) || 15));
  const expiresAt = new Date(Date.now() + expiryDays * 24 * 60 * 60 * 1000);

  let caProfile = null;
  if (payload.caProfileId && mongoose.isObjectIdOrHexString(payload.caProfileId)) {
    caProfile = await CaProfile.findOne({ _id: payload.caProfileId, tenantId: tenant._id }).lean();
  }

  const caName = String(payload.caName || caProfile?.name || "Chartered Accountant").trim();
  const caEmail = String(payload.caEmail || caProfile?.email || "").trim().toLowerCase();
  const caPhone = String(payload.caPhone || caProfile?.phone || "").trim();
  const rawPin = String(payload.pin || "").trim();
  if (rawPin && !/^\d{4,6}$/.test(rawPin)) {
    const err = new Error("Security PIN must be 4 to 6 digits");
    err.statusCode = 400;
    throw err;
  }

  const title =
    String(payload.title || "").trim() ||
    `${tenant.businessName || "Company"} CA Data (${fromDate} to ${toDate})`;

  const doc = await CaShareLink.create({
    tenantId: tenant._id,
    caProfileId: caProfile?._id || null,
    caName,
    caEmail,
    caPhone,
    title,
    periodPreset: String(payload.periodPreset || "custom"),
    fromDate,
    toDate,
    sections,
    hasPin: Boolean(rawPin),
    pinHash: rawPin ? hashPin(rawPin) : "",
    expiresAt,
    createdBy: actorString(user),
  });

  const token = createCaPortalToken({
    tenantId: tenant._id,
    shareId: doc._id,
    expiresAt,
  });

  doc.token = token;
  await doc.save();

  if (!skipLog) {
    await CaShareLog.create({
      tenantId: tenant._id,
      caProfileId: caProfile?._id || null,
      shareLinkId: doc._id,
      caName,
      caEmail,
      caPhone,
      channel: "PORTAL_LINK",
      format: "PORTAL",
      fromDate,
      toDate,
      sections,
      status: "SUCCESS",
      sharedBy: actorString(user),
      sharedAt: new Date(),
    });
  }

  return sanitizeLink(doc.toObject());
};

const listCaShareLinks = async ({ tenant }) => {
  const { CaShareLink } = getModelsForTenant(tenant);
  const rows = await CaShareLink.find({ tenantId: tenant._id })
    .sort({ createdAt: -1 })
    .limit(50)
    .lean();
  return rows.map(sanitizeLink);
};

const revokeCaShareLink = async ({ tenant, user, id }) => {
  const { CaShareLink } = getModelsForTenant(tenant);
  const doc = await CaShareLink.findOneAndUpdate(
    { _id: id, tenantId: tenant._id },
    { $set: { revokedAt: new Date(), revokedBy: actorString(user) } },
    { new: true },
  ).lean();
  if (!doc) {
    const err = new Error("Share link not found");
    err.statusCode = 404;
    throw err;
  }
  return sanitizeLink(doc);
};

const getCaOverview = async ({ tenant, query = {} }) => {
  const { CaProfile, CaShareLink, CaShareLog } = getModelsForTenant(tenant);
  const [dataset, profiles, links, logs] = await Promise.all([
    extractCaDataset({
      tenant,
      fromDate: query.fromDate,
      toDate: query.toDate,
      sections: ALL_CA_SECTIONS,
    }),
    CaProfile.find({ tenantId: tenant._id, isActive: { $ne: false } })
      .sort({ isDefault: -1, createdAt: -1 })
      .lean(),
    CaShareLink.find({ tenantId: tenant._id }).sort({ createdAt: -1 }).limit(30).lean(),
    CaShareLog.find({ tenantId: tenant._id }).sort({ sharedAt: -1 }).limit(40).lean(),
  ]);

  return {
    company: dataset.company,
    period: dataset.period,
    overview: dataset.overview,
    warnings: dataset.warnings,
    availableSections: ALL_CA_SECTIONS.map((key) => ({
      key,
      label: SECTION_LABELS[key] || key,
    })),
    dataset,
    profiles: profiles.map(sanitizeProfile),
    links: links.map(sanitizeLink),
    logs,
  };
};

const downloadCaExport = async ({ tenant, user, payload = {} }) => {
  const { CaShareLog } = getModelsForTenant(tenant);
  const format = String(payload.format || "ZIP").toUpperCase();
  const dataset = await extractCaDataset({
    tenant,
    fromDate: payload.fromDate,
    toDate: payload.toDate,
    sections: payload.sections,
  });

  const artifact = await exportCaArtifact({ dataset, format });
  const channelMap = {
    EXCEL: "DOWNLOAD_EXCEL",
    ZIP: "DOWNLOAD_ZIP",
    GSTR1_JSON: "DOWNLOAD_GSTR1_JSON",
    TALLY_XML: "DOWNLOAD_TALLY_XML",
  };

  await CaShareLog.create({
    tenantId: tenant._id,
    caProfileId: payload.caProfileId || null,
    caName: String(payload.caName || "Self Download").trim(),
    channel: channelMap[artifact.format] || "DOWNLOAD_ZIP",
    format: artifact.format,
    fromDate: dataset.period.fromDate,
    toDate: dataset.period.toDate,
    sections: dataset.sections,
    status: "SUCCESS",
    summarySnapshot: dataset.overview,
    sharedBy: actorString(user),
    sharedAt: new Date(),
  });

  return artifact;
};

const buildCaEmailHtml = ({ dataset, caName, messageNote, portalUrl, pin }) => {
  const co = dataset.company || {};
  const ov = dataset.overview || {};
  const inr = (n) =>
    `₹${Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  return `
  <div style="font-family:Segoe UI,Roboto,Arial,sans-serif;max-width:640px;margin:0 auto;color:#0f172a;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;">
    <div style="background:#1e40af;color:#ffffff;padding:20px 24px;">
      <div style="font-size:12px;opacity:.85;text-transform:uppercase;letter-spacing:.6px;">TrueBill ERP — Chartered Accountant Data Pack</div>
      <h2 style="margin:6px 0 0;font-size:20px;">${co.name || "Business Accounts"}</h2>
      <div style="font-size:13px;opacity:.9;margin-top:4px;">GSTIN: ${co.gstin || "Not Set"} &nbsp;|&nbsp; Period: ${dataset.period.fromDate} to ${dataset.period.toDate}</div>
    </div>
    <div style="padding:22px 24px;background:#ffffff;">
      <p style="margin:0 0 14px;">Dear <strong>${caName || "CA"}</strong>,</p>
      <p style="margin:0 0 16px;color:#334155;">${
        messageNote
          ? String(messageNote).replace(/</g, "&lt;")
          : "Please find attached the accounting, GST (GSTR-1 / GSTR-3B), and TallyPrime import pack for the above period."
      }</p>

      <table style="width:100%;border-collapse:collapse;margin:14px 0 18px;font-size:13px;">
        <tr style="background:#f8fafc;">
          <td style="padding:9px 12px;border:1px solid #e2e8f0;">Sales Invoices (${ov.salesCount || 0})</td>
          <td style="padding:9px 12px;border:1px solid #e2e8f0;text-align:right;font-weight:600;">${inr(ov.salesTotal)}</td>
        </tr>
        <tr>
          <td style="padding:9px 12px;border:1px solid #e2e8f0;">Purchase Bills (${ov.purchaseCount || 0})</td>
          <td style="padding:9px 12px;border:1px solid #e2e8f0;text-align:right;font-weight:600;">${inr(ov.purchaseTotal)}</td>
        </tr>
        <tr style="background:#f8fafc;">
          <td style="padding:9px 12px;border:1px solid #e2e8f0;">Output GST vs Input ITC</td>
          <td style="padding:9px 12px;border:1px solid #e2e8f0;text-align:right;font-weight:600;">${inr(ov.salesTax)} / ${inr(ov.purchaseItc)}</td>
        </tr>
        <tr>
          <td style="padding:9px 12px;border:1px solid #e2e8f0;">Approved Expenses (${ov.expenseCount || 0})</td>
          <td style="padding:9px 12px;border:1px solid #e2e8f0;text-align:right;font-weight:600;">${inr(ov.expenseTotal)}</td>
        </tr>
      </table>

      ${
        portalUrl
          ? `<div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:10px;padding:14px 16px;margin:16px 0;">
              <div style="font-weight:700;color:#1e3a8a;margin-bottom:6px;">Read-Only Online CA Portal</div>
              <div style="font-size:13px;color:#1e40af;margin-bottom:10px;">View live tables & download Excel / Tally XML / GSTR JSON directly:</div>
              <a href="${portalUrl}" style="display:inline-block;background:#1d4ed8;color:#ffffff;text-decoration:none;padding:9px 16px;border-radius:8px;font-weight:600;font-size:13px;">Open CA Portal</a>
              ${pin ? `<div style="margin-top:8px;font-size:12px;color:#1e3a8a;">Security PIN: <strong>${pin}</strong></div>` : ""}
            </div>`
          : ""
      }

      <p style="margin:18px 0 0;font-size:12px;color:#64748b;">Sent securely via TrueBill ERP.</p>
    </div>
  </div>`;
};

const sendCaEmail = async ({ tenant, user, payload = {}, isAuto = false }) => {
  const { CaProfile, CaShareLog } = getModelsForTenant(tenant);
  const toEmail = String(payload.caEmail || "").trim().toLowerCase();
  if (!toEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(toEmail)) {
    const err = new Error("Valid CA email address is required");
    err.statusCode = 400;
    throw err;
  }

  const caName = String(payload.caName || "CA").trim();
  const format = String(payload.format || "ZIP").toUpperCase();
  const dataset = await extractCaDataset({
    tenant,
    fromDate: payload.fromDate,
    toDate: payload.toDate,
    sections: payload.sections,
  });

  const artifact = await exportCaArtifact({ dataset, format });
  let linkObj = null;
  if (payload.includePortalLink !== false) {
    linkObj = await createCaShareLink({
      tenant,
      user,
      payload: {
        caProfileId: payload.caProfileId || null,
        caName,
        caEmail: toEmail,
        fromDate: dataset.period.fromDate,
        toDate: dataset.period.toDate,
        sections: dataset.sections,
        expiryDays: payload.expiryDays || 15,
        pin: payload.pin || "",
      },
      skipLog: true,
    });
  }

  const subject = `${dataset.company?.name || "TrueBill"} — CA Accounting & GST Pack (${dataset.period.fromDate} to ${dataset.period.toDate})`;
  const html = buildCaEmailHtml({
    dataset,
    caName,
    messageNote: payload.messageNote,
    portalUrl: linkObj?.portalUrl || "",
    pin: payload.pin ? String(payload.pin) : "",
  });

  await sendMail({
    to: toEmail,
    subject,
    html,
    attachments: [
      {
        filename: artifact.fileName,
        content: artifact.buffer,
        contentType: artifact.mimeType,
      },
    ],
  });

  if (payload.caProfileId && mongoose.isObjectIdOrHexString(payload.caProfileId)) {
    await CaProfile.updateOne(
      { _id: payload.caProfileId, tenantId: tenant._id },
      { $set: { lastSharedAt: new Date() } },
    );
  }

  const log = await CaShareLog.create({
    tenantId: tenant._id,
    caProfileId: payload.caProfileId || null,
    shareLinkId: linkObj?._id || null,
    caName,
    caEmail: toEmail,
    channel: isAuto ? "AUTO_MONTHLY" : "EMAIL",
    format: artifact.format,
    fromDate: dataset.period.fromDate,
    toDate: dataset.period.toDate,
    sections: dataset.sections,
    status: "SUCCESS",
    summarySnapshot: dataset.overview,
    sharedBy: isAuto ? "scheduler" : actorString(user),
    sharedAt: new Date(),
  });

  return {
    sent: true,
    to: toEmail,
    fileName: artifact.fileName,
    portalUrl: linkObj?.portalUrl || "",
    log,
  };
};

const sendCaWhatsApp = async ({ tenant, user, payload = {} }) => {
  const { CaProfile, CaShareLog } = getModelsForTenant(tenant);
  const rawPhone = String(payload.caPhone || "").trim();
  const digits = rawPhone.replace(/\D/g, "");
  if (digits.length < 10) {
    const err = new Error("Valid CA WhatsApp / mobile number is required");
    err.statusCode = 400;
    throw err;
  }
  const waNumber = digits.length === 10 ? `91${digits}` : digits;
  const caName = String(payload.caName || "CA").trim();

  const linkObj = await createCaShareLink({
    tenant,
    user,
    payload: {
      caProfileId: payload.caProfileId || null,
      caName,
      caPhone: rawPhone,
      fromDate: payload.fromDate,
      toDate: payload.toDate,
      sections: payload.sections,
      expiryDays: payload.expiryDays || 15,
      pin: payload.pin || "",
    },
    skipLog: true,
  });

  const dataset = await extractCaDataset({
    tenant,
    fromDate: linkObj.fromDate,
    toDate: linkObj.toDate,
    sections: ["summary"],
  });
  const co = dataset.company || {};
  const ov = dataset.overview || {};
  const inr = (n) =>
    `Rs.${Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  const messageText = [
    `Hello ${caName},`,
    `Sharing accounting & GST data for *${co.name || "our business"}*${co.gstin ? ` (GSTIN: ${co.gstin})` : ""}.`,
    ``,
    `Period: ${linkObj.fromDate} to ${linkObj.toDate}`,
    `• Sales (${ov.salesCount || 0}): ${inr(ov.salesTotal)}`,
    `• Purchases (${ov.purchaseCount || 0}): ${inr(ov.purchaseTotal)}`,
    `• Net GST Est.: ${inr(ov.netGstPayable)}`,
    ``,
    `Open Read-Only CA Portal (View & Download Excel / Tally XML / GSTR-1 JSON):`,
    `${linkObj.portalUrl}`,
    payload.pin ? `Access PIN: ${payload.pin}` : null,
    ``,
    `Sent via TrueBill ERP`,
  ]
    .filter(Boolean)
    .join("\n");

  const settings = await MessagingSettings.findOne({ tenantId: tenant._id })
    .select("+whatsapp.accessToken")
    .lean();

  let deliveredViaApi = false;
  let apiMessageId = null;

  const useDefaultWhatsApp = Boolean(
    settings?.useDefaultNumber || settings?.provider === "truebill_default",
  );
  const hasOwnCreds = Boolean(
    !useDefaultWhatsApp &&
      settings?.whatsapp?.phoneNumberId &&
      settings?.whatsapp?.accessToken,
  );

  if (settings?.mode === "business" && (useDefaultWhatsApp || hasOwnCreds)) {
    try {
      const creds = hasOwnCreds
        ? {
            phoneId: String(settings.whatsapp.phoneNumberId).trim(),
            token: decrypt(settings.whatsapp.accessToken),
          }
        : undefined;
      const res = await whatsapp.sendText({
        to: waNumber,
        text: messageText,
        ...(creds ? { creds } : {}),
      });
      deliveredViaApi = true;
      apiMessageId = res?.messageId || null;
    } catch {
      // Fallback to wa.me manual link if 24h Meta window is closed
      deliveredViaApi = false;
    }
  }

  if (payload.caProfileId && mongoose.isObjectIdOrHexString(payload.caProfileId)) {
    await CaProfile.updateOne(
      { _id: payload.caProfileId, tenantId: tenant._id },
      { $set: { lastSharedAt: new Date() } },
    );
  }

  await CaShareLog.create({
    tenantId: tenant._id,
    caProfileId: payload.caProfileId || null,
    shareLinkId: linkObj._id,
    caName,
    caPhone: rawPhone,
    channel: "WHATSAPP",
    format: "PORTAL",
    fromDate: linkObj.fromDate,
    toDate: linkObj.toDate,
    sections: linkObj.sections,
    status: "SUCCESS",
    summarySnapshot: dataset.overview,
    sharedBy: actorString(user),
    sharedAt: new Date(),
  });

  if (deliveredViaApi) {
    const costPaise = resolveMessageCostPaise({
      settings,
      channel: "whatsapp",
      kind: "message",
      mode: "business",
    });
    await MessageLog.create({
      tenantId: tenant._id,
      channel: "whatsapp",
      kind: "message",
      mode: "business",
      to: waNumber,
      customerName: caName || "CA / Auditor",
      customerCode: "CA",
      invoiceNumber: "CA Portal",
      status: "sent",
      providerMessageId: apiMessageId || undefined,
      billable: costPaise > 0,
      costPaise,
      billingMonth: getIstMonthKey(),
      createdBy: user?._id || user?.userId || undefined,
    }).catch(() => {});
  }

  const waUrl = `https://wa.me/${waNumber}?text=${encodeURIComponent(messageText)}`;

  return {
    mode: deliveredViaApi ? "business" : "manual",
    apiMessageId,
    waUrl,
    messageText,
    portalUrl: linkObj.portalUrl,
    link: linkObj,
  };
};

/* ============================================================================
   PUBLIC READ-ONLY CA PORTAL ACCESS
============================================================================ */

const resolvePublicShareContext = async ({ token, unlockToken = "", pin = "", clientIp = "" }) => {
  const parsed = verifyCaPortalToken(token);
  if (!parsed) {
    const err = new Error("CA Share link is invalid or has expired");
    err.statusCode = 410;
    throw err;
  }

  const tenant = await Tenant.findById(parsed.tenantId);
  if (!tenant || tenant.isActive === false) {
    const err = new Error("Business account is unavailable");
    err.statusCode = 404;
    throw err;
  }

  await ensureTenantConnection(tenant);
  const models = getModelsForTenant(tenant);

  const link = await models.CaShareLink.findById(parsed.shareId)
    .select("+pinHash")
    .lean();

  if (!link) {
    const err = new Error("CA Share link not found");
    err.statusCode = 404;
    throw err;
  }
  if (link.revokedAt) {
    const err = new Error("This CA Share link was revoked by the business owner");
    err.statusCode = 410;
    throw err;
  }
  if (new Date(link.expiresAt).getTime() < Date.now()) {
    const err = new Error("This CA Share link has expired");
    err.statusCode = 410;
    throw err;
  }

  const taxConfig = models.TaxConfiguration
    ? await models.TaxConfiguration.findOne({ tenantId: tenant._id }).lean()
    : null;

  if (link.hasPin && link.pinHash) {
    const proofOk =
      unlockToken &&
      verifyUnlockProof({ token: unlockToken, shareId: link._id, pinHash: link.pinHash });
    const pinOk = pin && verifyPin(pin, link.pinHash);

    if (!proofOk && !pinOk) {
      return {
        requiresPin: true,
        tenant,
        link,
        meta: {
          title: link.title,
          caName: link.caName,
          fromDate: link.fromDate,
          toDate: link.toDate,
          expiresAt: link.expiresAt,
          companyName: tenant.businessName,
          gstin: tenant.gstNo || taxConfig?.gstin || "",
        },
      };
    }

    await models.CaShareLink.updateOne(
      { _id: link._id },
      {
        $inc: { accessCount: 1 },
        $set: { lastAccessedAt: new Date(), lastAccessedIp: String(clientIp || "").slice(0, 64) },
      },
    );

    const freshProof = proofOk ? unlockToken : createUnlockProof({ shareId: link._id, pinHash: link.pinHash });
    return {
      requiresPin: false,
      unlockToken: freshProof,
      tenant,
      link,
    };
  }

  await models.CaShareLink.updateOne(
    { _id: link._id },
    {
      $inc: { accessCount: 1 },
      $set: { lastAccessedAt: new Date(), lastAccessedIp: String(clientIp || "").slice(0, 64) },
    },
  );

  return {
    requiresPin: false,
    unlockToken: "",
    tenant,
    link,
  };
};

const getPublicPortalPayload = async (opts) => {
  const ctx = await resolvePublicShareContext(opts);
  if (ctx.requiresPin) {
    return {
      requiresPin: true,
      meta: ctx.meta,
    };
  }

  const dataset = await extractCaDataset({
    tenant: ctx.tenant,
    fromDate: ctx.link.fromDate,
    toDate: ctx.link.toDate,
    sections: ctx.link.sections,
  });

  return {
    requiresPin: false,
    unlockToken: ctx.unlockToken,
    link: {
      title: ctx.link.title,
      caName: ctx.link.caName,
      fromDate: ctx.link.fromDate,
      toDate: ctx.link.toDate,
      expiresAt: ctx.link.expiresAt,
      sections: ctx.link.sections,
    },
    dataset,
  };
};

const downloadPublicPortalExport = async ({ format = "ZIP", ...opts }) => {
  const ctx = await resolvePublicShareContext(opts);
  if (ctx.requiresPin) {
    const err = new Error("PIN required to download CA data");
    err.statusCode = 403;
    throw err;
  }

  const dataset = await extractCaDataset({
    tenant: ctx.tenant,
    fromDate: ctx.link.fromDate,
    toDate: ctx.link.toDate,
    sections: ctx.link.sections,
  });

  return exportCaArtifact({ dataset, format });
};

module.exports = {
  ALL_CA_SECTIONS,
  SECTION_LABELS,
  listCaProfiles,
  saveCaProfile,
  deleteCaProfile,
  createCaShareLink,
  listCaShareLinks,
  revokeCaShareLink,
  getCaOverview,
  downloadCaExport,
  sendCaEmail,
  sendCaWhatsApp,
  getPublicPortalPayload,
  downloadPublicPortalExport,
};
