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
    docType,
    mode: "business",
    createdBy: userId,
    ...def.logFields(doc),
  };

  let to = phone || "";

  try {
    if (!force) {
      const duplicateFilter = {
        tenantId,
        channel: "whatsapp",
        invoiceNumber: logBase.invoiceNumber,
        status: { $ne: "failed" },
        ...(docType === "eway"
          ? { docType: "eway" }
          : {
              kind: def.messageKind,
              $or: [{ docType }, { docType: { $exists: false } }, { docType: null }],
            }),
      };
      const already = await MessageLog.exists(duplicateFilter);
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
    logBase.templateName = templateName;

    const buildHeader = async (kind) => {
      if (kind === "document") {
        const pdf = await renderDocumentPdf({ tenantId, docType, ref: number });
        const filename = def.filename(doc);
        const mediaId = await uploadMedia({ buffer: pdf, filename, creds });
        return { type: "document", id: mediaId, filename };
      }
      if (kind === "image") {
        try {
          const imgBuffer = await renderDocumentImage({ tenantId, docType, ref: number });
          const mediaId = await uploadMedia({
            buffer: imgBuffer,
            filename: `${def.number(doc)}.jpg`,
            mimeType: "image/jpeg",
            creds,
          });
          return { type: "image", id: mediaId };
        } catch (err) {
          console.warn("[share] screenshot failed, falling back to link:", err.message);
          const safeLogo = /^https?:\/\//i.test(String(tenant?.logo || "").trim())
            ? String(tenant.logo).trim()
            : "https://truebill.trustiqtech.com/truebill-icon-192.png";
          return {
            type: "image",
            link: safeLogo,
          };
        }
      }
      return undefined;
    };

    const configuredHeaderType =
      templateOverride?.headerType ||
      (template?.attachPdf || templateName.includes("pdf")
        ? "document"
        : template?.hasImageHeader || templateName === "sales_invoice_bill_truebill" || templateName.endsWith("_truebill")
          ? rule.headerType || "image"
          : rule.headerType || "image");

    const headerCache = {};
    const getHeader = async (kind) => {
      if (!kind || kind === "none") return undefined;
      if (!headerCache[kind]) {
        headerCache[kind] = await buildHeader(kind);
      }
      return headerCache[kind];
    };

    const header = await getHeader(configuredHeaderType);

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
      templateOverride?.hasUrlButton === true ||
      template?.hasUrlButton === true ||
      ((templateName === "sales_invoice_bill_truebill" ||
        templateName.endsWith("_truebill")) &&
        templateName !== "sales_order_bill_truebill");
    const urlButtonParams = useUrlButton ? [docToken] : [];

    let messageId;
    let finalTemplateName = templateName;
    const isBuiltInTruebillTpl =
      templateName === "sales_invoice_bill_truebill" || templateName.endsWith("_truebill");
    const effectiveKeys = isBuiltInTruebillTpl && keys.length !== 5 ? def.defaultVariableKeys : keys;
    const bodyVariables = effectiveKeys.map((k) => values[k]);

    const fitVariables = (vars, count) => {
      const adjusted = [...vars];
      while (adjusted.length < count) adjusted.push("-");
      if (adjusted.length > count) adjusted.length = count;
      return adjusted;
    };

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
      const details = sendErr?.meta?.error_data?.details || sendErr?.message || "";
      const errCode = sendErr?.meta?.code;
      const isParamIssue = [132000, 132018, 131008, 131009].includes(errCode) ||
        /param|header|button/i.test(details);
      const match = details.match(/expected number of params \((\d+)\)/i);

      if (isParamIssue) {
        let recovered = null;
        let nextVars = match && match[1] ? fitVariables(bodyVariables, parseInt(match[1], 10)) : bodyVariables;
        let nextBtn =
          errCode === 132018 || /does not contain button/i.test(details)
            ? []
            : /button/i.test(details) && urlButtonParams.length === 0
              ? [docToken]
              : urlButtonParams;

        let candidateHeaders = [header];
        if (/header|format|image|document/i.test(details) || errCode === 132018 || !match) {
          if (/image/i.test(details) && configuredHeaderType !== "image") {
            candidateHeaders = [await getHeader("image"), header, undefined];
          } else if (/document/i.test(details) && configuredHeaderType !== "document") {
            candidateHeaders = [await getHeader("document"), header, undefined];
          } else if (/does not contain header|unexpected header|no header/i.test(details)) {
            candidateHeaders = [undefined];
          } else {
            candidateHeaders = [
              header,
              configuredHeaderType !== "image" ? await getHeader("image") : undefined,
              configuredHeaderType !== "document" ? await getHeader("document") : undefined,
              undefined,
            ].filter((v, idx, arr) => idx === arr.indexOf(v));
          }
        }

        const btnCandidates =
          nextBtn.length !== urlButtonParams.length
            ? [nextBtn]
            : [urlButtonParams, urlButtonParams.length ? [] : [docToken]];

        for (const h of candidateHeaders) {
          if (recovered) break;
          for (const b of btnCandidates) {
            try {
              const retrySent = await sendTemplate({
                to,
                templateName,
                language,
                bodyVariables: nextVars,
                header: h,
                urlButtonParams: b,
                creds,
              });
              recovered = retrySent;
              break;
            } catch (retryErr) {
              const rDetails = retryErr?.meta?.error_data?.details || retryErr?.message || "";
              const rMatch = rDetails.match(/expected number of params \((\d+)\)/i);
              if (rMatch && rMatch[1]) {
                nextVars = fitVariables(bodyVariables, parseInt(rMatch[1], 10));
                try {
                  recovered = await sendTemplate({
                    to,
                    templateName,
                    language,
                    bodyVariables: nextVars,
                    header: h,
                    urlButtonParams: b,
                    creds,
                  });
                  break;
                } catch {
                  /* continue trying candidate combos */
                }
              }
            }
          }
        }

        if (recovered) {
          messageId = recovered.messageId;
        } else if (templateName !== "sales_invoice_bill_truebill") {
          // Final fallback to verified sales_invoice_bill_truebill structure
          finalTemplateName =
            process.env.WHATSAPP_SALES_INVOICE_TEMPLATE || "sales_invoice_bill_truebill";
          const stdKeys = ["customerName", "invoiceNumber", "amountNumber", "companyName", "contact"];
          const stdVars = stdKeys.map((k, idx) => values[k] ?? bodyVariables[idx] ?? "-");
          const fallbackHeader = await getHeader("image");
          const fallbackSent = await sendTemplate({
            to,
            templateName: finalTemplateName,
            language: "en",
            bodyVariables: stdVars,
            header: fallbackHeader,
            urlButtonParams: [docToken],
            creds,
          });
          messageId = fallbackSent.messageId;
        } else {
          throw sendErr;
        }
      } else if (
        templateName !== "sales_invoice_bill_truebill" &&
        (errCode === 132001 || /template name does not exist/i.test(sendErr?.message || ""))
      ) {
        finalTemplateName =
          process.env.WHATSAPP_SALES_INVOICE_TEMPLATE || "sales_invoice_bill_truebill";
        const stdKeys = ["customerName", "invoiceNumber", "amountNumber", "companyName", "contact"];
        const stdVars = stdKeys.map((k, idx) => values[k] ?? bodyVariables[idx] ?? "-");
        const fallbackHeader = await getHeader("image");
        const fallbackSent = await sendTemplate({
          to,
          templateName: finalTemplateName,
          language: "en",
          bodyVariables: stdVars,
          header: fallbackHeader,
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
        templateName: logBase.templateName || undefined,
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
