const MessageLog = require("../../models/MessageLog");
const MessageTemplate = require("../../models/MessageTemplate");
const MessagingSettings = require("../../models/MessagingSettings");
const {
  resolveMessageCostPaise,
  getIstMonthKey,
} = require("../messaging/messagingBilling.service");
const {
  sendTemplate,
  uploadMedia,
  normalizePhone,
  httpError,
} = require("../whatsapp.service");
const { decrypt } = require("../documents/secretBox");
const { renderDocumentPdf, renderDocumentImage } = require("./pdfRenderer.service");
const { createDocToken } = require("./documentToken");
const { getDocumentType } = require("./registry");
const { resolveModuleRule } = require("./whatsappModuleCatalog");
const {
  getTenantAccountingModels,
} = require("../../tenancy/tenantAccountingModels");
const {
  getReadyTenantConnection,
  ensureTenantConnection,
} = require("../../tenancy/tenantConnectionManager");

const inFlight = new Set();

const isRetryable = (e) =>
  e.retryable !== false && (e.retryable === true || e.statusCode === undefined);

const isUsingDefaultWhatsApp = (settings) =>
  Boolean(settings?.useDefaultNumber || settings?.provider === "truebill_default");

/* Per-tenant WhatsApp credentials. Returns undefined to fall back to .env */
const loadCreds = (settings) => {
  if (isUsingDefaultWhatsApp(settings)) return undefined;
  const encrypted = settings?.whatsapp?.accessToken;
  const phoneId = String(settings?.whatsapp?.phoneNumberId || "").trim();
  if (!encrypted || !phoneId) return undefined;
  try {
    return {
      token: decrypt(encrypted),
      phoneId,
    };
  } catch {
    throw httpError(
      "Saved WhatsApp token could not be decrypted. Re-enter it in settings.",
      400,
    );
  }
};

/**
 * shareDocumentOnWhatsApp({ tenant, userId, docType, ref, phone?, force?, canRetry?, isAuto?, templateOverride? })
 */
const shareDocumentOnWhatsApp = async ({
  tenant,
  userId,
  docType,
  ref,
  phone,
  force = false,
  canRetry = false,
  isAuto = false,
  templateOverride = null,
}) => {
  const def = getDocumentType(docType);
  const tenantId = tenant._id ?? tenant.id;
  await ensureTenantConnection(tenant);
  const models = getTenantAccountingModels(getReadyTenantConnection(tenant));

  const settings = await MessagingSettings.findOne({ tenantId })
    .select("+whatsapp.accessToken")
    .lean();

  if (settings?.mode !== "business") {
    throw httpError("Business API mode is off.", 409);
  }
  if (settings?.whatsappEnabled === false) {
    throw httpError("WhatsApp sending is turned off in Messaging Settings.", 409);
  }

  const rule = resolveModuleRule(settings, docType);
  if (!rule.enabled) {
    throw httpError(`WhatsApp is disabled for ${rule.label} in Messaging Settings.`, 409);
  }
  if (isAuto && !rule.autoSend) {
    throw httpError(`Auto-send on WhatsApp is disabled for ${rule.label}.`, 409);
  }

  const creds = loadCreds(settings);

  const doc = await def.load({ models, tenantId, ref });
  def.assertShareable?.(doc);
  const number = def.number(doc);

  const lockKey = `${tenantId}:${docType}:${number}`;
  if (inFlight.has(lockKey)) {
    throw httpError("This document is already being sent.", 409);
  }
  inFlight.add(lockKey);

  const logBase = {
    tenantId,
    channel: "whatsapp",
    kind: def.messageKind,
    mode: "business",
    createdBy: userId,
    ...def.logFields(doc),
  };

  let to = phone || "";

  try {
    if (!force) {
      const already = await MessageLog.exists({
        tenantId,
        channel: "whatsapp",
        kind: def.messageKind,
        invoiceNumber: logBase.invoiceNumber,
        status: { $ne: "failed" },
      });
      if (already) throw httpError("Already sent on WhatsApp.", 409);
    }

    const rawPhone = phone || (await def.phone({ models, tenantId, doc }));
    if (!rawPhone) throw httpError("Recipient has no phone number saved.");
    to = normalizePhone(rawPhone);

    const desiredTemplateName =
      templateOverride?.name || rule.templateName || def.whatsappTemplate;

    const template = await MessageTemplate.findOne({
      tenantId,
      channel: "whatsapp",
      name: desiredTemplateName,
      isDeleted: false,
    }).lean();

    const values = def.variables(doc, tenant);
    const keys =
      templateOverride?.variableKeys?.length
        ? templateOverride.variableKeys
        : template?.variableKeys?.length
          ? template.variableKeys
          : def.defaultVariableKeys;

    const templateName = templateOverride?.name || template?.name || desiredTemplateName;
    const language = templateOverride?.language || rule.language || template?.language || "en";

    const configuredHeaderType =
      templateOverride?.headerType ||
      (template?.attachPdf || templateName.includes("pdf")
        ? "document"
        : template?.hasImageHeader || templateName === "sales_invoice_bill_truebill" || templateName.endsWith("_truebill")
          ? rule.headerType || "image"
          : rule.headerType || "image");

    let header;
    if (configuredHeaderType === "document") {
      const pdf = await renderDocumentPdf({ tenantId, docType, ref: number });
      const filename = def.filename(doc);
      const mediaId = await uploadMedia({ buffer: pdf, filename, creds });
      header = { type: "document", id: mediaId, filename };
    } else if (configuredHeaderType === "image") {
      try {
        const imgBuffer = await renderDocumentImage({ tenantId, docType, ref: number });
        const mediaId = await uploadMedia({
          buffer: imgBuffer,
          filename: `${def.number(doc)}.jpg`,
          mimeType: "image/jpeg",
          creds,
        });
        header = { type: "image", id: mediaId };
      } catch (err) {
        console.warn("[share] screenshot failed, falling back to link:", err.message);
        header = {
          type: "image",
          link: tenant?.logo || "https://truebill.trustiqtech.com/assets/bill-header.png",
        };
      }
    }

    let docToken = "";
    try {
      docToken = createDocToken({
        tenantId,
        docType,
        ref: number,
        ttlMinutes: 90 * 24 * 60,
      });
    } catch {
      docToken = number;
    }

    const useUrlButton =
      templateName === "sales_invoice_bill_truebill" ||
      templateName.endsWith("_truebill") ||
      templateOverride?.hasUrlButton === true ||
      template?.hasUrlButton === true;
    const urlButtonParams = useUrlButton ? [docToken] : [];

    let messageId;
    let finalTemplateName = templateName;
    const bodyVariables = keys.map((k) => values[k]);

    try {
      const sent = await sendTemplate({
        to,
        templateName,
        language,
        bodyVariables,
        header,
        urlButtonParams,
        creds,
      });
      messageId = sent.messageId;
    } catch (sendErr) {
      // Auto-recover if Meta reports parameter count mismatch (#132000) or missing module template (#132001)
      const details = sendErr?.meta?.error_data?.details || sendErr?.message || "";
      const match = details.match(/expected number of params \((\d+)\)/i);
      if (sendErr?.meta?.code === 132000 && match && match[1]) {
        const expectedCount = parseInt(match[1], 10);
        const adjusted = [...bodyVariables];
        while (adjusted.length < expectedCount) adjusted.push("-");
        if (adjusted.length > expectedCount) adjusted.length = expectedCount;

        const retrySent = await sendTemplate({
          to,
          templateName,
          language,
          bodyVariables: adjusted,
          header,
          urlButtonParams,
          creds,
        });
        messageId = retrySent.messageId;
      } else if (
        templateName !== "sales_invoice_bill_truebill" &&
        (sendErr?.meta?.code === 132001 || /template name does not exist/i.test(sendErr?.message || ""))
      ) {
        finalTemplateName = process.env.WHATSAPP_SALES_INVOICE_TEMPLATE || "sales_invoice_bill_truebill";
        const fallbackSent = await sendTemplate({
          to,
          templateName: finalTemplateName,
          language,
          bodyVariables,
          header,
          urlButtonParams: [docToken],
          creds,
        });
        messageId = fallbackSent.messageId;
      } else {
        throw sendErr;
      }
    }

    const costPaise = resolveMessageCostPaise({
      settings,
      channel: "whatsapp",
      kind: def.messageKind,
      mode: "business",
    });
    await MessageLog.create({
      ...logBase,
      to,
      templateName: finalTemplateName,
      status: "sent",
      providerMessageId: messageId,
      billable: costPaise > 0,
      costPaise,
      billingMonth: getIstMonthKey(),
    });

    return { messageId, to, templateName: finalTemplateName };
  } catch (error) {
    const willRetry = canRetry && isRetryable(error);
    if (error.statusCode !== 409 && !willRetry) {
      await MessageLog.create({
        ...logBase,
        to,
        status: "failed",
        error: error.message,
        costPaise: 0,
      }).catch(() => {});
    }
    throw error;
  } finally {
    inFlight.delete(lockKey);
  }
};

/* Fire and forget, with 3 attempts. Never affects the caller. */
const RETRY_DELAYS = [0, 15000, 60000];

const queueDocumentShare = (args) => {
  console.log(`[share] queued ${args.docType} ${args.ref}`);

  const attempt = (n) => {
    const last = n === RETRY_DELAYS.length - 1;
    shareDocumentOnWhatsApp({ ...args, canRetry: !last })
      .then((r) => console.log(`[share] SENT ${args.ref} to ${r.to} (${r.messageId})`))
      .catch((error) => {
        if (error.statusCode === 409) {
          console.log(`[share] skipped ${args.ref}: ${error.message}`);
          return;
        }
        if (!last && isRetryable(error)) {
          console.log(`[share] attempt ${n + 1} failed, retrying: ${error.message}`);
          setTimeout(() => attempt(n + 1), RETRY_DELAYS[n + 1]);
          return;
        }
        console.error(`[share] FAILED ${args.ref}:`, error.message);
      });
  };
  setImmediate(() => attempt(0));
};

module.exports = { shareDocumentOnWhatsApp, queueDocumentShare };
