const mongoose = require("mongoose");

const {
  getTenantAccountingModels,
} = require("../../../tenancy/tenantAccountingModels");

const {
  getReadyTenantConnection,
} = require("../../../tenancy/tenantConnectionManager");
const { encryptTenantSecret } = require("../../../utils/tenantSecretCrypto");

const LEDGER_FIELDS = [
  "outputCgstLedgerId",
  "outputSgstLedgerId",
  "outputIgstLedgerId",
  "inputCgstLedgerId",
  "inputSgstLedgerId",
  "inputIgstLedgerId",
];

const REGISTRATION_TYPES = ["REGULAR", "COMPOSITION", "UNREGISTERED"];
const GST_RATES = [0, 5, 12, 18, 28];
const GSTIN_REGEX = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

const createError = (message, statusCode = 400) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
};

const normalizeText = (value) => String(value ?? "").trim();

const validateObjectId = (value, fieldName) => {
  if (!mongoose.isObjectIdOrHexString(value)) {
    throw createError(`${fieldName} must be a valid ObjectId`);
  }

  return value;
};

const resolveContext = ({ tenant }) => {
  const tenantId = tenant?._id ?? tenant?.id;

  validateObjectId(tenantId, "tenantId");

  const connection = getReadyTenantConnection(tenant);
  const models = getTenantAccountingModels(connection);

  for (const name of ["TaxConfiguration", "Ledger", "AuditLog"]) {
    if (!models[name]) {
      throw createError(`Tenant model ${name} is unavailable`, 500);
    }
  }

  return { tenantId, connection, models };
};

const normalizePayload = (payload = {}) => {
  const registrationType = normalizeText(
    payload.registrationType || "REGULAR",
  ).toUpperCase();

  if (!REGISTRATION_TYPES.includes(registrationType)) {
    throw createError("Invalid registration type");
  }

  let gstin = normalizeText(payload.gstin).toUpperCase() || null;
  let stateCode = null;

  if (registrationType === "UNREGISTERED") {
    gstin = null;
    stateCode = normalizeText(payload.stateCode) || null;
  } else {
    if (!gstin || !GSTIN_REGEX.test(gstin)) {
      throw createError("A valid 15-character GSTIN is required");
    }

    stateCode = gstin.slice(0, 2);
  }

  if (stateCode && !/^\d{2}$/.test(stateCode)) {
    throw createError("State code must be two digits");
  }

  const defaultGstRate = Number(payload.defaultGstRate ?? 18);

  if (!GST_RATES.includes(defaultGstRate)) {
    throw createError("Default GST rate must be 0, 5, 12, 18 or 28");
  }

  const data = { registrationType, gstin, stateCode, defaultGstRate };

  for (const field of LEDGER_FIELDS) {
    const value = normalizeText(payload[field]);
    data[field] = value ? validateObjectId(value, field) : null;
  }

  if (payload.gspIntegration && typeof payload.gspIntegration === "object") {
    const gsp = payload.gspIntegration;
    const provider = normalizeText(gsp.provider || "SANDBOX").toUpperCase();
    const environment = normalizeText(gsp.environment || "SANDBOX").toUpperCase();
    data.gspIntegration = {
      enabled: Boolean(gsp.enabled),
      provider: ["SANDBOX", "MASTERGST", "CLEARTAX", "CUSTOM"].includes(provider)
        ? provider
        : "SANDBOX",
      environment: ["SANDBOX", "PRODUCTION"].includes(environment)
        ? environment
        : "SANDBOX",
      baseUrl: normalizeText(gsp.baseUrl),
      clientId: normalizeText(gsp.clientId),
      username: normalizeText(gsp.username),
    };
    if (normalizeText(gsp.clientSecret)) {
      data.gspIntegration._plainClientSecret = normalizeText(gsp.clientSecret);
    }
    if (normalizeText(gsp.password)) {
      data.gspIntegration._plainPassword = normalizeText(gsp.password);
    }
  }

  const ids = LEDGER_FIELDS.map((field) => data[field]).filter(Boolean);

  if (new Set(ids.map(String)).size !== ids.length) {
    throw createError("Each tax ledger can be mapped to only one tax type");
  }

  return data;
};

const getTaxConfiguration = async ({ tenant }) => {
  const { models, tenantId } = resolveContext({ tenant });

  const [configuration, ledgers] = await Promise.all([
    models.TaxConfiguration.findOne({ tenantId }).lean(),
    models.Ledger.find({ tenantId, isActive: true })
      .select("_id code name")
      .sort({ code: 1 })
      .lean(),
  ]);

  const tenantGstin = normalizeText(tenant?.gstNo).toUpperCase();
  const hasValidTenantGstin = GSTIN_REGEX.test(tenantGstin);

  return {
    configuration: sanitizeConfiguration(configuration),
    ledgers,
    tenantDefaults: {
      gstin: hasValidTenantGstin ? tenantGstin : "",
      stateCode: hasValidTenantGstin ? tenantGstin.slice(0, 2) : "",
    },
  };
};

const sanitizeConfiguration = (config) => {
  if (!config) return null;
  const obj = typeof config.toObject === "function" ? config.toObject() : { ...config };
  const gsp = obj.gspIntegration || {};
  obj.gspIntegration = {
    enabled: Boolean(gsp.enabled),
    provider: gsp.provider || "SANDBOX",
    environment: gsp.environment || "SANDBOX",
    baseUrl: gsp.baseUrl || "",
    clientId: gsp.clientId || "",
    username: gsp.username || "",
    hasClientSecret: Boolean(gsp.clientSecretEnc),
    hasPassword: Boolean(gsp.passwordEnc),
  };
  return obj;
};

const STANDARD_GST_LEDGERS = [
  {
    field: "outputCgstLedgerId",
    code: "OUTPUT_CGST",
    name: "Output CGST",
    groupCode: "DUTIES_TAXES_LIABILITY",
    groupName: "Duties & Taxes (Output)",
    nature: "LIABILITY",
    normalBalance: "CREDIT",
    description: "Output Central GST payable",
  },
  {
    field: "outputSgstLedgerId",
    code: "OUTPUT_SGST",
    name: "Output SGST",
    groupCode: "DUTIES_TAXES_LIABILITY",
    groupName: "Duties & Taxes (Output)",
    nature: "LIABILITY",
    normalBalance: "CREDIT",
    description: "Output State GST payable",
  },
  {
    field: "outputIgstLedgerId",
    code: "OUTPUT_IGST",
    name: "Output IGST",
    groupCode: "DUTIES_TAXES_LIABILITY",
    groupName: "Duties & Taxes (Output)",
    nature: "LIABILITY",
    normalBalance: "CREDIT",
    description: "Output Integrated GST payable",
  },
  {
    field: "inputCgstLedgerId",
    code: "INPUT_CGST",
    name: "Input CGST",
    groupCode: "DUTIES_TAXES_ASSET",
    groupName: "Duties & Taxes (Input)",
    nature: "ASSET",
    normalBalance: "DEBIT",
    description: "Input Central GST available for set-off",
  },
  {
    field: "inputSgstLedgerId",
    code: "INPUT_SGST",
    name: "Input SGST",
    groupCode: "DUTIES_TAXES_ASSET",
    groupName: "Duties & Taxes (Input)",
    nature: "ASSET",
    normalBalance: "DEBIT",
    description: "Input State GST available for set-off",
  },
  {
    field: "inputIgstLedgerId",
    code: "INPUT_IGST",
    name: "Input IGST",
    groupCode: "DUTIES_TAXES_ASSET",
    groupName: "Duties & Taxes (Input)",
    nature: "ASSET",
    normalBalance: "DEBIT",
    description: "Input Integrated GST available for set-off",
  },
];

const autoSetupTaxConfiguration = async ({
  tenant,
  userId,
  ipAddress,
  payload = {},
}) => {
  const { models, tenantId, connection } = resolveContext({ tenant });
  validateObjectId(userId, "userId");

  if (!models.LedgerGroup) {
    throw createError("Tenant model LedgerGroup is unavailable", 500);
  }

  const session = await connection.startSession();
  let createdLedgerCount = 0;
  let result;

  try {
    await session.withTransaction(async () => {
      const existingConfig = await models.TaxConfiguration.findOne({ tenantId }).session(
        session,
      );

      // Ensure both Duties & Taxes ledger groups exist
      const groupByCode = new Map();
      const neededGroups = [
        {
          code: "DUTIES_TAXES_LIABILITY",
          name: "Duties & Taxes (Output)",
          nature: "LIABILITY",
        },
        {
          code: "DUTIES_TAXES_ASSET",
          name: "Duties & Taxes (Input)",
          nature: "ASSET",
        },
      ];

      for (const gDef of neededGroups) {
        let group = await models.LedgerGroup.findOne({
          tenantId,
          code: gDef.code,
        }).session(session);

        if (!group) {
          group = await models.LedgerGroup.findOne({
            tenantId,
            nature: gDef.nature,
            name: { $regex: /tax|duties/i },
          }).session(session);
        }

        if (!group) {
          const [createdGroup] = await models.LedgerGroup.create(
            [
              {
                tenantId,
                code: gDef.code,
                name: gDef.name,
                nature: gDef.nature,
                isSystem: true,
                isActive: true,
              },
            ],
            { session, ordered: true },
          );
          group = createdGroup;
        }
        groupByCode.set(gDef.code, group);
      }

      const mappedIds = {};

      for (const def of STANDARD_GST_LEDGERS) {
        let ledger = await models.Ledger.findOne({
          tenantId,
          code: def.code,
          isActive: true,
        }).session(session);

        if (!ledger) {
          ledger = await models.Ledger.findOne({
            tenantId,
            name: { $regex: new RegExp(`^${def.name}$`, "i") },
            isActive: true,
          }).session(session);
        }

        if (!ledger) {
          const group = groupByCode.get(def.groupCode);
          const [createdLedger] = await models.Ledger.create(
            [
              {
                tenantId,
                ledgerGroupId: group._id,
                code: def.code,
                name: def.name,
                type: "TAX",
                nature: def.nature,
                normalBalance: def.normalBalance,
                openingBalance: 0,
                openingBalanceType: def.normalBalance,
                currentBalance: 0,
                currentBalanceType: def.normalBalance,
                description: def.description,
                isSystem: true,
                isActive: true,
              },
            ],
            { session, ordered: true },
          );
          ledger = createdLedger;
          createdLedgerCount += 1;
        }

        mappedIds[def.field] = ledger._id;
      }

      const candidateGstin = normalizeText(
        payload.gstin || existingConfig?.gstin || tenant?.gstNo,
      ).toUpperCase();
      const validGstin = GSTIN_REGEX.test(candidateGstin) ? candidateGstin : null;

      let registrationType = normalizeText(
        payload.registrationType || existingConfig?.registrationType,
      ).toUpperCase();
      if (!REGISTRATION_TYPES.includes(registrationType)) {
        registrationType = validGstin ? "REGULAR" : "UNREGISTERED";
      }
      if (registrationType !== "UNREGISTERED" && !validGstin) {
        registrationType = "UNREGISTERED";
      }

      const rawStateCode = normalizeText(
        payload.stateCode || existingConfig?.stateCode,
      );
      const stateCode =
        registrationType === "UNREGISTERED"
          ? /^\d{2}$/.test(rawStateCode)
            ? rawStateCode
            : null
          : validGstin.slice(0, 2);

      const candidateRate = Number(
        payload.defaultGstRate ?? existingConfig?.defaultGstRate ?? 18,
      );
      const defaultGstRate = GST_RATES.includes(candidateRate) ? candidateRate : 18;

      const configData = {
        registrationType,
        gstin: registrationType === "UNREGISTERED" ? null : validGstin,
        stateCode,
        defaultGstRate,
        ...mappedIds,
      };

      let action;
      let oldData = null;

      if (existingConfig) {
        oldData = existingConfig.toObject();
        Object.assign(existingConfig, configData, { updatedBy: userId });
        await existingConfig.save({ session });
        result = existingConfig;
        action = "UPDATE";
      } else {
        const [created] = await models.TaxConfiguration.create(
          [{ tenantId, ...configData, createdBy: userId, updatedBy: userId }],
          { session },
        );
        result = created;
        action = "CREATE";
      }

      await models.AuditLog.create(
        [
          {
            tenantId,
            userId,
            action,
            module: "TAX_CONFIGURATION",
            documentId: result._id,
            oldData,
            newData: result.toObject(),
            ipAddress,
          },
        ],
        { session, ordered: true },
      );
    });
  } finally {
    await session.endSession();
  }

  const ledgers = await models.Ledger.find({ tenantId, isActive: true })
    .select("_id code name")
    .sort({ code: 1 })
    .lean();

  return {
    configuration: result,
    ledgers,
    createdLedgerCount,
  };
};

const saveTaxConfiguration = async ({
  tenant,
  userId,
  ipAddress,
  payload = {},
}) => {
  const { models, tenantId, connection } = resolveContext({ tenant });

  validateObjectId(userId, "userId");

  const data = normalizePayload(payload);

  const ledgerIds = LEDGER_FIELDS.map((field) => data[field]).filter(Boolean);

  if (ledgerIds.length) {
    const found = await models.Ledger.find({
      tenantId,
      _id: { $in: ledgerIds },
      isActive: true,
    })
      .select("_id")
      .lean();

    if (found.length !== ledgerIds.length) {
      throw createError(
        "One or more selected ledgers are missing, inactive, or belong to another tenant",
        409,
      );
    }
  }

  const session = await connection.startSession();

  try {
    let result;

    await session.withTransaction(async () => {
      const existing = await models.TaxConfiguration.findOne({
        tenantId,
      }).session(session);

      if (data.gspIntegration) {
        const prevGsp = existing?.gspIntegration || {};
        const nextSecret = data.gspIntegration._plainClientSecret
          ? encryptTenantSecret(data.gspIntegration._plainClientSecret)
          : (prevGsp.clientSecretEnc || "");
        const nextPass = data.gspIntegration._plainPassword
          ? encryptTenantSecret(data.gspIntegration._plainPassword)
          : (prevGsp.passwordEnc || "");
        delete data.gspIntegration._plainClientSecret;
        delete data.gspIntegration._plainPassword;
        data.gspIntegration.clientSecretEnc = nextSecret;
        data.gspIntegration.passwordEnc = nextPass;
      }

      let action;
      let oldData = null;

      if (existing) {
        oldData = existing.toObject();
        Object.assign(existing, data, { updatedBy: userId });
        await existing.save({ session });
        result = existing;
        action = "UPDATE";
      } else {
        const [created] = await models.TaxConfiguration.create(
          [{ tenantId, ...data, createdBy: userId, updatedBy: userId }],
          { session },
        );

        result = created;
        action = "CREATE";
      }

      await models.AuditLog.create(
        [
          {
            tenantId,
            userId,
            action,
            module: "TAX_CONFIGURATION",
            documentId: result._id,
            oldData,
            newData: result.toObject(),
            ipAddress,
          },
        ],
        { session, ordered: true },
      );
    });

    return sanitizeConfiguration(result);
  } finally {
    await session.endSession();
  }
};

module.exports = {
  getTaxConfiguration,
  saveTaxConfiguration,
  autoSetupTaxConfiguration,
};
