const crypto = require("crypto");
const { decryptTenantSecret } = require("../../utils/tenantSecretCrypto");

const createError = (message, statusCode = 400) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
};

const PROVIDERS = {
  MASTERGST: {
    SANDBOX: "https://api.mastergst.com/einvoice",
    PRODUCTION: "https://api.mastergst.com/einvoice",
  },
  CLEARTAX: {
    SANDBOX: "https://api-sandbox.clear.in/einv/v2/eInvoice",
    PRODUCTION: "https://api.clear.in/einv/v2/eInvoice",
  },
};

const getGspSettings = async ({ models, tenantId }) => {
  const taxConfig = models?.TaxConfiguration
    ? await models.TaxConfiguration.findOne({ tenantId }).lean()
    : null;

  const gsp = taxConfig?.gspIntegration || {};
  if (!gsp.enabled) {
    throw createError(
      "Direct GSP API is not enabled. Configure GSP credentials in Tax Configuration first.",
      400,
    );
  }

  const provider = String(gsp.provider || "SANDBOX").toUpperCase();
  const environment = String(gsp.environment || "SANDBOX").toUpperCase();
  const baseUrl =
    String(gsp.baseUrl || "").trim().replace(/\/+$/, "") ||
    PROVIDERS[provider]?.[environment] ||
    "";

  return {
    provider,
    environment,
    baseUrl,
    gstin: String(taxConfig?.gstin || "").trim().toUpperCase(),
    clientId: String(gsp.clientId || "").trim(),
    clientSecret: gsp.clientSecretEnc ? decryptTenantSecret(gsp.clientSecretEnc) : "",
    username: String(gsp.username || "").trim(),
    password: gsp.passwordEnc ? decryptTenantSecret(gsp.passwordEnc) : "",
  };
};

const assertLiveCredentials = (cfg) => {
  if (!cfg.baseUrl) {
    throw createError("GSP API Base URL is required for the selected provider.");
  }
  if (!cfg.clientId || !cfg.clientSecret || !cfg.username || !cfg.password) {
    throw createError(
      "GSP Client ID, Client Secret, API Username, and API Password are required in Tax Configuration.",
    );
  }
};

/**
 * Generates IRN via Sandbox simulator or live GSP API (MasterGST / ClearTax / Custom).
 */
const generateIrnViaGsp = async ({ tenant, models, tenantId, nicPayload, invoice }) => {
  const cfg = await getGspSettings({ models, tenantId });

  if (cfg.provider === "SANDBOX") {
    const seed = `${tenantId}:${invoice.invoiceNumber}:${invoice.totalAmountPaise}:${Date.now()}`;
    const irn = crypto.createHash("sha256").update(seed).digest("hex");
    const ackNumber = `11${Date.now().toString().slice(-13)}`;
    const ackDate = new Date();
    const doc = nicPayload?.[0] || {};
    const signedQrCode = JSON.stringify({
      SellerGstin: doc?.SellerDtls?.Gstin || cfg.gstin || tenant?.gstNo || "",
      BuyerGstin: doc?.BuyerDtls?.Gstin || invoice.customerGstNo || "URP",
      DocNo: invoice.invoiceNumber,
      DocDt: doc?.DocDtls?.Dt || "",
      TotInvVal: Number(((invoice.totalAmountPaise || 0) / 100).toFixed(2)),
      Irn: irn,
      AckNo: ackNumber,
      Mode: "GSP_SANDBOX",
    });
    return { irn, ackNumber, ackDate, signedQrCode };
  }

  assertLiveCredentials(cfg);

  const doc = Array.isArray(nicPayload) ? nicPayload[0] : nicPayload;
  const endpoint =
    cfg.provider === "CLEARTAX"
      ? `${cfg.baseUrl}/generate`
      : `${cfg.baseUrl}/type/GENERATE/version/V1_03`;

  const headers = {
    "Content-Type": "application/json",
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    username: cfg.username,
    password: cfg.password,
    gstin: cfg.gstin || String(tenant?.gstNo || "").toUpperCase(),
    "X-Cleartax-Auth-Token": cfg.clientSecret,
  };

  const resp = await fetch(endpoint, {
    method: "PUT",
    headers,
    body: JSON.stringify(cfg.provider === "CLEARTAX" ? [doc] : doc),
  });

  const body = await resp.json().catch(() => ({}));
  const first = Array.isArray(body) ? body[0] : body?.data || body?.govt_response || body;
  const irn = first?.Irn || first?.irn;
  const ackNumber = first?.AckNo || first?.ackNo || first?.ackNumber;

  if (!resp.ok || !irn || !ackNumber) {
    const errMsg =
      first?.ErrorDetails?.[0]?.ErrorMessage ||
      body?.status_desc ||
      body?.message ||
      body?.error?.message ||
      `GSP IRN generation failed (${resp.status})`;
    throw createError(errMsg, 502);
  }

  return {
    irn: String(irn).trim().toLowerCase(),
    ackNumber: String(ackNumber).trim(),
    ackDate: first?.AckDt ? new Date(first.AckDt) : new Date(),
    signedQrCode: String(first?.SignedQRCode || first?.signedQrCode || "").trim(),
  };
};

/**
 * Generates an E-Way Bill via Sandbox simulator or live GSP API.
 */
const generateEwayViaGsp = async ({ tenant, models, tenantId, ewbPayload, invoice }) => {
  const cfg = await getGspSettings({ models, tenantId });

  if (cfg.provider === "SANDBOX") {
    const digits = `${Math.floor(100000000000 + Math.random() * 899999999999)}`;
    return {
      ewbNumber: digits.slice(0, 12),
      ewbDate: new Date(),
      validUntil: null,
    };
  }

  assertLiveCredentials(cfg);

  const doc = ewbPayload?.billLists?.[0] || ewbPayload;
  const endpoint =
    cfg.provider === "CLEARTAX"
      ? `${cfg.baseUrl}/ewaybill`
      : `${cfg.baseUrl}/type/GENERATE_EWB/version/V1_03`;

  const resp = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      username: cfg.username,
      password: cfg.password,
      gstin: cfg.gstin || String(tenant?.gstNo || "").toUpperCase(),
      "X-Cleartax-Auth-Token": cfg.clientSecret,
    },
    body: JSON.stringify(doc),
  });

  const body = await resp.json().catch(() => ({}));
  const data = body?.data || body?.govt_response || body;
  const ewbNumber = String(data?.ewayBillNo || data?.EwbNo || data?.ewbNumber || "").replace(/\D/g, "");

  if (!resp.ok || ewbNumber.length !== 12) {
    const errMsg =
      body?.error?.message ||
      body?.message ||
      body?.status_desc ||
      `GSP E-Way Bill generation failed (${resp.status})`;
    throw createError(errMsg, 502);
  }

  return {
    ewbNumber,
    ewbDate: data?.ewayBillDate ? new Date(data.ewayBillDate) : new Date(),
    validUntil: data?.validUpto ? new Date(data.validUpto) : null,
    sourceInvoice: invoice?.invoiceNumber,
  };
};

module.exports = {
  generateIrnViaGsp,
  generateEwayViaGsp,
};
