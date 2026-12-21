"use strict";

const crypto = require("crypto");
const zlib = require("zlib");
const mongoose = require("mongoose");
const BackupConfig = require("../../models/BackupConfig");
const DatabaseBackupLog = require("../../models/DatabaseBackupLog");
const Tenant = require("../../models/Tenant");
const secretBox = require("../documents/secretBox");
const { decryptTenantSecret } = require("../../utils/tenantSecretCrypto");
const { getEffectiveTenantDatabaseName } = require("../../tenancy/tenantConnectionManager");
const b2 = require("./b2S3Client");

const SYSTEM_DBS = new Set(["admin", "local", "config"]);
const PROTECTED_RESTORE_COLLECTIONS = new Set(["databasebackuplogs", "backupconfigs"]);

let activeOperation = null;

const getEjson = () => {
  const ejson = mongoose.mongo?.BSON?.EJSON;
  if (!ejson?.serialize || !ejson?.deserialize) {
    throw new Error("MongoDB BSON EJSON serializer is unavailable");
  }
  return ejson;
};

const fallbackKey = () =>
  crypto
    .createHash("sha256")
    .update(String(process.env.JWT_SECRET || "truebill-backup-fallback-key"))
    .digest();

const encryptSecret = (plain) => {
  if (!plain) return "";
  if (process.env.SETTINGS_ENCRYPTION_KEY?.length === 64) {
    return secretBox.encrypt(plain);
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", fallbackKey(), iv);
  const enc = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), enc].map((b) => b.toString("base64")).join(".");
};

const decryptSecret = (payload) => {
  if (!payload) return "";
  try {
    if (process.env.SETTINGS_ENCRYPTION_KEY?.length === 64) {
      return secretBox.decrypt(payload);
    }
  } catch {
    // try fallback key below if encrypted before SETTINGS_ENCRYPTION_KEY was set
  }
  const [iv, tag, enc] = String(payload)
    .split(".")
    .map((p) => Buffer.from(p, "base64"));
  const decipher = crypto.createDecipheriv("aes-256-gcm", fallbackKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
};

const getIstNowParts = (date = new Date()) => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  })
    .formatToParts(date)
    .reduce((acc, p) => {
      acc[p.type] = p.value;
      return acc;
    }, {});

  const hour = Number(parts.hour === "24" ? 0 : parts.hour);
  const minute = Number(parts.minute);
  const second = Number(parts.second);
  const dateKeyIST = `${parts.year}-${parts.month}-${parts.day}`;
  const stampIST = `${dateKeyIST}_${String(hour).padStart(2, "0")}-${String(minute).padStart(2, "0")}-${String(second).padStart(2, "0")}`;

  return {
    dateKeyIST,
    stampIST,
    hour,
    minute,
  };
};

const cleanCredential = (val) =>
  String(val || "")
    .trim()
    .replace(/^["']|["']$/g, "");

const normalizePrefix = (prefix) => {
  const clean = String(prefix || "mongo-backups/")
    .trim()
    .replace(/^\/+/, "");
  if (!clean) return "";
  return clean.endsWith("/") ? clean : `${clean}/`;
};

const resolveRegion = (endpoint, region) => {
  const cleanReg = String(region || "").trim().toLowerCase();
  const match = String(endpoint || "").match(/s3\.([a-z0-9-]+)\.backblazeb2\.com/i);
  if (match?.[1]) {
    return match[1].toLowerCase();
  }
  return cleanReg || "us-east-005";
};

const resolveBackupConfig = async () => {
  const doc = await BackupConfig.findOne({ key: "default" })
    .select("+secretAccessKeyEncrypted")
    .lean();

  const envKeyId = String(process.env.B2_KEY_ID || "").trim();
  const envSecret = String(process.env.B2_APP_KEY || "").trim();
  const dbKeyId = String(doc?.accessKeyId || "").trim();

  let secretAccessKey = "";
  if (doc?.secretAccessKeyEncrypted) {
    try {
      secretAccessKey = decryptSecret(doc.secretAccessKeyEncrypted);
    } catch {
      secretAccessKey = "";
    }
  }

  const accessKeyId = dbKeyId || envKeyId;
  if (!secretAccessKey && (!dbKeyId || dbKeyId === envKeyId)) {
    secretAccessKey = envSecret;
  }

  const endpoint = b2.normalizeEndpoint(
    doc?.endpoint || process.env.B2_ENDPOINT || "https://s3.us-east-005.backblazeb2.com",
  );
  const region =
    String(doc?.region || "").trim() ||
    String(process.env.B2_REGION || "").trim() ||
    "us-east-005";
  const bucketName =
    String(doc?.bucketName || "").trim() ||
    String(process.env.B2_BUCKET || "").trim() ||
    "TrustIQbackup";
  const keyPrefix = normalizePrefix(
    doc?.keyPrefix !== undefined ? doc.keyPrefix : process.env.B2_PREFIX || "mongo-backups/",
  );

  return {
    enabled: doc?.enabled !== undefined ? Boolean(doc.enabled) : true,
    scheduleHourIST:
      Number.isInteger(doc?.scheduleHourIST) ? doc.scheduleHourIST : 2,
    scheduleMinuteIST:
      Number.isInteger(doc?.scheduleMinuteIST) ? doc.scheduleMinuteIST : 0,
    retentionDays: Math.max(1, Number(doc?.retentionDays) || 30),
    endpoint,
    region,
    bucketName,
    keyPrefix,
    accessKeyId,
    secretAccessKey,
    hasSecretKey: Boolean(secretAccessKey),
    updatedAt: doc?.updatedAt || null,
  };
};

const toPublicAdminConfig = (cfg) => ({
  enabled: cfg.enabled,
  scheduleHourIST: cfg.scheduleHourIST,
  scheduleMinuteIST: cfg.scheduleMinuteIST,
  retentionDays: cfg.retentionDays,
  endpoint: cfg.endpoint,
  region: cfg.region,
  bucketName: cfg.bucketName,
  keyPrefix: cfg.keyPrefix,
  accessKeyId: cfg.accessKeyId,
  hasSecretKey: cfg.hasSecretKey,
  updatedAt: cfg.updatedAt,
});

const saveBackupConfig = async (payload = {}, updatedBy = "") => {
  const existing = await BackupConfig.findOne({ key: "default" })
    .select("+secretAccessKeyEncrypted")
    .lean();

  const incomingKeyId = cleanCredential(
    payload.accessKeyId !== undefined ? payload.accessKeyId : existing?.accessKeyId || "",
  );
  const incomingSecret = cleanCredential(payload.secretAccessKey || "");
  const effectivePrevKeyId =
    existing?.accessKeyId || String(process.env.B2_KEY_ID || "").trim();
  const envMatchesIncoming =
    incomingKeyId && incomingKeyId === String(process.env.B2_KEY_ID || "").trim();
  if (
    !payload.clearKeys &&
    incomingKeyId &&
    !incomingSecret &&
    ((effectivePrevKeyId && incomingKeyId !== effectivePrevKeyId) ||
      (!existing?.secretAccessKeyEncrypted && !envMatchesIncoming))
  ) {
    const err = new Error(
      "You changed the Backblaze keyID — please also enter its matching Application Key (K00...).",
    );
    err.statusCode = 400;
    throw err;
  }

  const resolvedEndpoint = b2.normalizeEndpoint(
    payload.endpoint || existing?.endpoint || "https://s3.us-east-005.backblazeb2.com",
  );
  const resolvedRegion = resolveRegion(
    resolvedEndpoint,
    payload.region || existing?.region || "us-east-005",
  );

  const $set = {
    key: "default",
    enabled: payload.enabled !== undefined ? Boolean(payload.enabled) : (existing?.enabled ?? true),
    scheduleHourIST: Math.min(
      23,
      Math.max(0, Number(payload.scheduleHourIST ?? existing?.scheduleHourIST ?? 2) || 0),
    ),
    scheduleMinuteIST: Math.min(
      59,
      Math.max(0, Number(payload.scheduleMinuteIST ?? existing?.scheduleMinuteIST ?? 0) || 0),
    ),
    retentionDays: Math.min(
      3650,
      Math.max(1, Number(payload.retentionDays ?? existing?.retentionDays ?? 30) || 30),
    ),
    endpoint: resolvedEndpoint,
    region: resolvedRegion,
    bucketName: String(payload.bucketName || existing?.bucketName || "TrustIQbackup").trim(),
    keyPrefix: normalizePrefix(
      payload.keyPrefix !== undefined
        ? payload.keyPrefix
        : existing?.keyPrefix ?? "mongo-backups/",
    ),
    accessKeyId: payload.clearKeys ? "" : incomingKeyId,
    updatedBy: String(updatedBy || ""),
  };

  if (payload.clearKeys) {
    $set.secretAccessKeyEncrypted = "";
  } else if (incomingSecret) {
    $set.secretAccessKeyEncrypted = encryptSecret(incomingSecret);
  }

  await BackupConfig.findOneAndUpdate(
    { key: "default" },
    { $set },
    { upsert: true, new: true },
  );

  const fresh = await resolveBackupConfig();
  return toPublicAdminConfig(fresh);
};

const testBackupConnection = async (override = {}) => {
  const cfg = await resolveBackupConfig();
  const endpoint = override.endpoint ? b2.normalizeEndpoint(override.endpoint) : cfg.endpoint;
  const region = resolveRegion(endpoint, override.region || cfg.region);
  const bucketName = String(override.bucketName || cfg.bucketName).trim();
  const keyPrefix =
    override.keyPrefix !== undefined ? normalizePrefix(override.keyPrefix) : cfg.keyPrefix;
  const accessKeyId = cleanCredential(override.accessKeyId || cfg.accessKeyId);
  const incomingSecret = cleanCredential(override.secretAccessKey || "");
  if (cfg.accessKeyId && accessKeyId !== cfg.accessKeyId && !incomingSecret) {
    const err = new Error(
      "You changed the Backblaze keyID — please also enter its matching Application Key (K00...).",
    );
    err.statusCode = 400;
    throw err;
  }
  const secretAccessKey = incomingSecret || cfg.secretAccessKey;

  const files = await b2.listObjects({
    endpoint,
    region,
    accessKeyId,
    secretAccessKey,
    bucketName,
    prefix: keyPrefix,
    maxKeys: 5,
  });

  return {
    connected: true,
    bucketName,
    endpoint,
    region,
    objectSampleCount: files.length,
  };
};

const cleanupExpiredBackups = async (cfg) => {
  if (!cfg.retentionDays || cfg.retentionDays <= 0) return 0;
  const cutoffMs = Date.now() - cfg.retentionDays * 24 * 60 * 60 * 1000;
  const objects = await b2.listObjects({
    endpoint: cfg.endpoint,
    region: cfg.region,
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    bucketName: cfg.bucketName,
    prefix: cfg.keyPrefix,
    maxKeys: 500,
  });

  let deleted = 0;
  for (const obj of objects) {
    if (!obj.key.endsWith(".ejson.gz")) continue;
    const modTime = new Date(obj.lastModified || 0).getTime();
    if (modTime > 0 && modTime < cutoffMs) {
      await b2.deleteObject({
        endpoint: cfg.endpoint,
        region: cfg.region,
        accessKeyId: cfg.accessKeyId,
        secretAccessKey: cfg.secretAccessKey,
        bucketName: cfg.bucketName,
        key: obj.key,
      });
      deleted += 1;
    }
  }
  return deleted;
};

const dumpDatabaseToMap = async (mongoClient, dbName) => {
  const db = mongoClient.db(dbName);
  const colInfos = await db.listCollections({}, { nameOnly: true }).toArray();
  const collectionsMap = {};
  let collectionsCount = 0;
  let documentsCount = 0;

  for (const colInfo of colInfos) {
    const collName = colInfo.name;
    if (!collName || collName.startsWith("system.")) continue;

    const coll = db.collection(collName);
    const docs = await coll.find({}).toArray();
    let indexes = [];
    try {
      indexes = await coll.indexes();
    } catch {
      indexes = [];
    }

    collectionsMap[collName] = {
      indexes: indexes.filter((idx) => idx.name !== "_id_"),
      documents: docs,
    };
    collectionsCount += 1;
    documentsCount += docs.length;
  }

  return { collectionsMap, collectionsCount, documentsCount };
};

const openTenantBackupTarget = async (tenant) => {
  const defaultClient = mongoose.connection.getClient();
  const targetDbName = getEffectiveTenantDatabaseName(tenant);

  if (tenant?.databaseTarget === "EXTERNAL_ATLAS") {
    let encrypted = tenant.externalMongoUriEncrypted;
    if (!encrypted && tenant?._id) {
      const fresh = await Tenant.findById(tenant._id)
        .select("+externalMongoUriEncrypted")
        .lean();
      encrypted = fresh?.externalMongoUriEncrypted || "";
    }
    if (!encrypted) {
      throw new Error(
        `External Atlas URI is missing for tenant ${tenant?.clientCode || tenant?._id}`,
      );
    }

    const plainUri = decryptTenantSecret(encrypted);
    const extConn = mongoose.createConnection(plainUri, {
      dbName: targetDbName,
      maxPoolSize: 3,
      serverSelectionTimeoutMS: 12000,
    });
    await extConn.asPromise();
    return {
      client: extConn.getClient(),
      dbName: targetDbName,
      close: () => extConn.close().catch(() => {}),
    };
  }

  return {
    client: defaultClient,
    dbName: targetDbName,
    close: async () => {},
  };
};

const runFullBackup = async ({
  backupType = "MANUAL",
  triggeredBy = "developer",
  dateKeyIST = "",
} = {}) => {
  if (activeOperation) {
    const err = new Error(`A database ${activeOperation} is already running. Please wait.`);
    err.statusCode = 409;
    throw err;
  }

  const client = mongoose.connection?.getClient?.();
  if (mongoose.connection.readyState !== 1 || !client) {
    const err = new Error("MongoDB connection is not ready");
    err.statusCode = 503;
    throw err;
  }

  const cfg = await resolveBackupConfig();
  if (!cfg.accessKeyId || !cfg.secretAccessKey) {
    const err = new Error(
      "Backblaze B2 Key ID and Application Key are not configured yet.",
    );
    err.statusCode = 400;
    throw err;
  }

  activeOperation = "backup";
  const startedAt = new Date();
  const ist = getIstNowParts(startedAt);
  const fileName = `truebill-backup-${ist.stampIST}.ejson.gz`;
  const s3Key = `${cfg.keyPrefix}${fileName}`;

  const log = await DatabaseBackupLog.create({
    backupType,
    status: "RUNNING",
    fileName,
    bucketName: cfg.bucketName,
    s3Key,
    endpoint: cfg.endpoint,
    triggeredBy,
    dateKeyIST: dateKeyIST || ist.dateKeyIST,
    startedAt,
  });

  try {
    const EJSON = getEjson();
    const { databases: dbInfos } = await client.db("admin").admin().listDatabases();
    const targetDbNames = (dbInfos || [])
      .map((d) => d.name)
      .filter((name) => name && !SYSTEM_DBS.has(name));

    const databasesDump = {};
    let collectionsCount = 0;
    let documentsCount = 0;

    for (const dbName of targetDbNames) {
      const dumped = await dumpDatabaseToMap(client, dbName);
      databasesDump[dbName] = dumped.collectionsMap;
      collectionsCount += dumped.collectionsCount;
      documentsCount += dumped.documentsCount;
    }

    // Also back up any READY tenants hosted on external MongoDB Atlas clusters
    const externalTenants = await Tenant.find({
      databaseTarget: "EXTERNAL_ATLAS",
      storageMode: "DEDICATED",
      provisioningStatus: "READY",
      isActive: true,
    })
      .select("+externalMongoUriEncrypted")
      .lean();

    const externalTenantBackups = [];
    for (const extTenant of externalTenants) {
      const target = await openTenantBackupTarget(extTenant);
      try {
        const dumped = await dumpDatabaseToMap(target.client, target.dbName);
        const dumpKey = Object.prototype.hasOwnProperty.call(
          databasesDump,
          target.dbName,
        )
          ? `${target.dbName}__${extTenant.clientCode}`
          : target.dbName;
        databasesDump[dumpKey] = dumped.collectionsMap;
        targetDbNames.push(dumpKey);
        collectionsCount += dumped.collectionsCount;
        documentsCount += dumped.documentsCount;
        externalTenantBackups.push({
          clientCode: extTenant.clientCode,
          databaseName: target.dbName,
          dumpKey,
          host: extTenant.externalMongoHost || "",
        });
      } finally {
        await target.close();
      }
    }

    const payload = {
      format: "truebill-ejson-v1",
      createdAt: startedAt.toISOString(),
      createdAtIST: ist.stampIST,
      databasesCount: targetDbNames.length,
      collectionsCount,
      documentsCount,
      externalTenantBackups,
      databases: databasesDump,
    };

    const jsonString = JSON.stringify(EJSON.serialize(payload, { relaxed: false }));
    const gzipBuffer = zlib.gzipSync(Buffer.from(jsonString, "utf8"), { level: 6 });

    await b2.putObject({
      endpoint: cfg.endpoint,
      region: cfg.region,
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
      bucketName: cfg.bucketName,
      key: s3Key,
      buffer: gzipBuffer,
      contentType: "application/gzip",
    });

    await cleanupExpiredBackups(cfg).catch((e) =>
      console.warn("[dbBackup] Retention cleanup warning:", e.message),
    );

    const completedAt = new Date();
    const updatedLog = await DatabaseBackupLog.findByIdAndUpdate(
      log._id,
      {
        $set: {
          status: "SUCCESS",
          databasesCount: targetDbNames.length,
          databaseNames: targetDbNames,
          collectionsCount,
          documentsCount,
          sizeBytes: gzipBuffer.length,
          durationMs: completedAt.getTime() - startedAt.getTime(),
          completedAt,
        },
      },
      { new: true },
    ).lean();

    return updatedLog;
  } catch (error) {
    await DatabaseBackupLog.findByIdAndUpdate(log._id, {
      $set: {
        status: "FAILED",
        error: error?.message || "Backup failed",
        durationMs: Date.now() - startedAt.getTime(),
        completedAt: new Date(),
      },
    }).catch(() => {});
    throw error;
  } finally {
    activeOperation = null;
  }
};

const listTenantsForBackup = async () =>
  Tenant.find({ isDeleted: { $ne: true } })
    .select("_id clientCode businessName storageMode databaseTarget externalMongoHost databaseName externalDatabaseName status")
    .sort({ clientCode: 1 })
    .lean();

const runTenantBackup = async ({
  tenantCode,
  triggeredBy = "developer",
} = {}) => {
  const cleanCode = String(tenantCode || "").trim().toUpperCase();
  if (!cleanCode) {
    const err = new Error("Tenant code (e.g. TRD001) is required");
    err.statusCode = 400;
    throw err;
  }

  const tenant = await Tenant.findOne({ clientCode: cleanCode })
    .select("+externalMongoUriEncrypted")
    .lean();
  if (!tenant) {
    const err = new Error(`Tenant "${cleanCode}" not found`);
    err.statusCode = 404;
    throw err;
  }

  if (activeOperation) {
    const err = new Error(`A database ${activeOperation} is already running. Please wait.`);
    err.statusCode = 409;
    throw err;
  }

  const client = mongoose.connection?.getClient?.();
  if (mongoose.connection.readyState !== 1 || !client) {
    const err = new Error("MongoDB connection is not ready");
    err.statusCode = 503;
    throw err;
  }

  const cfg = await resolveBackupConfig();
  if (!cfg.accessKeyId || !cfg.secretAccessKey) {
    const err = new Error("Backblaze B2 Key ID and Application Key are not configured yet.");
    err.statusCode = 400;
    throw err;
  }

  activeOperation = "backup";
  const startedAt = new Date();
  const ist = getIstNowParts(startedAt);
  const fileName = `truebill-${cleanCode}-${ist.stampIST}.ejson.gz`;
  const s3Key = `${cfg.keyPrefix}tenants/${cleanCode}/${fileName}`;

  const log = await DatabaseBackupLog.create({
    backupType: "MANUAL",
    scope: "TENANT",
    tenantCode: cleanCode,
    status: "RUNNING",
    fileName,
    bucketName: cfg.bucketName,
    s3Key,
    endpoint: cfg.endpoint,
    triggeredBy,
    dateKeyIST: ist.dateKeyIST,
    startedAt,
  });

  try {
    const EJSON = getEjson();
    const mainDbName = mongoose.connection.name || "truebill";
    const mainDb = client.db(mainDbName);
    const databasesDump = {};
    const targetDbNames = [];
    let collectionsCount = 0;
    let documentsCount = 0;

    // Always include this tenant's own record + users from main DB
    const tenantCol = mainDb.collection("tenants");
    const usersCol = mainDb.collection("users");
    const tenantDocs = await tenantCol.find({ _id: tenant._id }).toArray();
    const userDocs = await usersCol.find({ tenantId: tenant._id }).toArray();
    databasesDump[mainDbName] = {
      tenants: { indexes: [], documents: tenantDocs },
      users: { indexes: [], documents: userDocs },
    };
    targetDbNames.push(mainDbName);
    collectionsCount += 2;
    documentsCount += tenantDocs.length + userDocs.length;

    if (tenant.storageMode === "DEDICATED" && tenant.databaseName) {
      const target = await openTenantBackupTarget(tenant);
      try {
        const dumped = await dumpDatabaseToMap(target.client, target.dbName);
        databasesDump[target.dbName] = dumped.collectionsMap;
        targetDbNames.push(target.dbName);
        collectionsCount += dumped.collectionsCount;
        documentsCount += dumped.documentsCount;
      } finally {
        await target.close();
      }
    } else {
      // Shared storage: dump tenantId-scoped collections in main DB
      const colInfos = await mainDb.listCollections({}, { nameOnly: true }).toArray();
      for (const colInfo of colInfos) {
        const collName = colInfo.name;
        if (!collName || collName.startsWith("system.") || ["tenants", "users"].includes(collName)) continue;
        const docs = await mainDb.collection(collName).find({ tenantId: tenant._id }).toArray();
        if (docs.length > 0) {
          databasesDump[mainDbName][collName] = { indexes: [], documents: docs };
          collectionsCount += 1;
          documentsCount += docs.length;
        }
      }
    }

    const payload = {
      format: "truebill-ejson-v1",
      scope: "TENANT",
      tenantCode: cleanCode,
      createdAt: startedAt.toISOString(),
      createdAtIST: ist.stampIST,
      databasesCount: targetDbNames.length,
      collectionsCount,
      documentsCount,
      databases: databasesDump,
    };

    const jsonString = JSON.stringify(EJSON.serialize(payload, { relaxed: false }));
    const gzipBuffer = zlib.gzipSync(Buffer.from(jsonString, "utf8"), { level: 6 });

    await b2.putObject({
      endpoint: cfg.endpoint,
      region: cfg.region,
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
      bucketName: cfg.bucketName,
      key: s3Key,
      buffer: gzipBuffer,
      contentType: "application/gzip",
    });

    const completedAt = new Date();
    return await DatabaseBackupLog.findByIdAndUpdate(
      log._id,
      {
        $set: {
          status: "SUCCESS",
          databasesCount: targetDbNames.length,
          databaseNames: targetDbNames,
          collectionsCount,
          documentsCount,
          sizeBytes: gzipBuffer.length,
          durationMs: completedAt.getTime() - startedAt.getTime(),
          completedAt,
        },
      },
      { new: true },
    ).lean();
  } catch (error) {
    await DatabaseBackupLog.findByIdAndUpdate(log._id, {
      $set: {
        status: "FAILED",
        error: error?.message || "Tenant backup failed",
        durationMs: Date.now() - startedAt.getTime(),
        completedAt: new Date(),
      },
    }).catch(() => {});
    throw error;
  } finally {
    activeOperation = null;
  }
};

const findTenantInBackupOrLive = async (backup, cleanCode) => {
  const liveTenant = await Tenant.findOne({ clientCode: cleanCode })
    .select("+externalMongoUriEncrypted")
    .lean();
  if (liveTenant) return liveTenant;

  for (const [, cols] of Object.entries(backup?.databases || {})) {
    const tDocs = cols?.tenants?.documents || cols?.tenants || [];
    if (Array.isArray(tDocs)) {
      const hit = tDocs.find(
        (t) => String(t?.clientCode || "").trim().toUpperCase() === cleanCode,
      );
      if (hit) return hit;
    }
  }
  return null;
};

const restoreCollectionDocs = async ({
  coll,
  docs,
  indexes = [],
  dropExisting,
  deleteFilter = {},
  isProtected = false,
}) => {
  if (dropExisting && !isProtected) {
    await coll.deleteMany(deleteFilter);
  }

  if (docs.length > 0) {
    const CHUNK = 500;
    for (let i = 0; i < docs.length; i += CHUNK) {
      const slice = docs.slice(i, i + CHUNK);
      if (dropExisting && !isProtected) {
        await coll.insertMany(slice, { ordered: false });
      } else {
        const ops = slice.map((doc) => ({
          replaceOne: {
            filter: { _id: doc._id },
            replacement: doc,
            upsert: true,
          },
        }));
        await coll.bulkWrite(ops, { ordered: false });
      }
    }
  }

  for (const idx of indexes) {
    if (!idx?.key) continue;
    try {
      const { v, ns, ...opts } = idx;
      await coll.createIndex(idx.key, opts);
    } catch {
      // ignore index collisions
    }
  }
};

const restoreFromBuffer = async ({
  buffer,
  sourceLabel = "uploaded-file",
  dropExisting = false,
  targetDatabases = null,
  tenantCode = "",
  triggeredBy = "developer",
}) => {
  if (activeOperation) {
    const err = new Error(`A database ${activeOperation} is already running. Please wait.`);
    err.statusCode = 409;
    throw err;
  }

  const client = mongoose.connection?.getClient?.();
  if (mongoose.connection.readyState !== 1 || !client) {
    const err = new Error("MongoDB connection is not ready");
    err.statusCode = 503;
    throw err;
  }

  if (!buffer || !Buffer.isBuffer(buffer) || buffer.length === 0) {
    const err = new Error("Backup file is empty");
    err.statusCode = 400;
    throw err;
  }

  const cleanTenantCode = String(tenantCode || "").trim().toUpperCase();

  activeOperation = "restore";
  const startedAt = new Date();
  const ist = getIstNowParts(startedAt);

  const log = await DatabaseBackupLog.create({
    backupType: "RESTORE",
    scope: cleanTenantCode ? "TENANT" : "FULL",
    tenantCode: cleanTenantCode,
    status: "RUNNING",
    fileName: sourceLabel.split("/").pop(),
    restoredFromKey: sourceLabel,
    dropExisting: Boolean(dropExisting),
    triggeredBy,
    dateKeyIST: ist.dateKeyIST,
    startedAt,
  });

  try {
    const EJSON = getEjson();
    let rawBuffer = buffer;
    try {
      rawBuffer = zlib.gunzipSync(buffer);
    } catch {
      // Allow plain JSON/EJSON if user uploaded uncompressed JSON
    }

    const parsed = JSON.parse(rawBuffer.toString("utf8"));
    const backup = EJSON.deserialize(parsed);

    if (backup?.format !== "truebill-ejson-v1" || !backup?.databases || typeof backup.databases !== "object") {
      throw new Error("Invalid TrueBill backup file format (expected truebill-ejson-v1)");
    }

    const restoredDbNames = [];
    let collectionsCount = 0;
    let documentsCount = 0;

    if (cleanTenantCode) {
      // Single-tenant restore (e.g., TRD001 only)
      if (backup.scope === "TENANT" && backup.tenantCode && backup.tenantCode !== cleanTenantCode) {
        throw new Error(
          `This backup file belongs to tenant ${backup.tenantCode}, not ${cleanTenantCode}`,
        );
      }

      const targetTenant = await findTenantInBackupOrLive(backup, cleanTenantCode);
      if (!targetTenant) {
        throw new Error(`Tenant "${cleanTenantCode}" not found in database or backup archive`);
      }

      const targetTenantIdStr = String(targetTenant._id);
      const mainDbName = mongoose.connection.name || "truebill";
      const mainBackupCols =
        backup.databases[mainDbName] ||
        Object.values(backup.databases).find((cols) => cols?.tenants) ||
        null;

      if (mainBackupCols) {
        const mainDb = client.db(mainDbName);
        restoredDbNames.push(mainDbName);

        // Restore this tenant's own Tenant doc and its Users safely (never touching other tenants)
        if (mainBackupCols.tenants) {
          const tDocs = (mainBackupCols.tenants.documents || mainBackupCols.tenants || []).filter(
            (d) => String(d?._id) === targetTenantIdStr || String(d?.clientCode || "").toUpperCase() === cleanTenantCode,
          );
          if (tDocs.length > 0) {
            await restoreCollectionDocs({
              coll: mainDb.collection("tenants"),
              docs: tDocs,
              dropExisting: false,
            });
            collectionsCount += 1;
            documentsCount += tDocs.length;
          }
        }

        if (mainBackupCols.users) {
          const uDocs = (mainBackupCols.users.documents || mainBackupCols.users || []).filter(
            (d) => String(d?.tenantId) === targetTenantIdStr,
          );
          if (uDocs.length > 0) {
            await restoreCollectionDocs({
              coll: mainDb.collection("users"),
              docs: uDocs,
              dropExisting: false,
            });
            collectionsCount += 1;
            documentsCount += uDocs.length;
          }
        }

        // Also restore shared tenant-scoped collections if tenant is not strictly dedicated or has main-DB docs
        for (const [collName, collData] of Object.entries(mainBackupCols)) {
          if (!collName || collName.startsWith("system.") || ["tenants", "users"].includes(collName) || PROTECTED_RESTORE_COLLECTIONS.has(collName)) {
            continue;
          }
          const rawDocs = Array.isArray(collData?.documents) ? collData.documents : [];
          const scopedDocs = rawDocs.filter((d) => String(d?.tenantId) === targetTenantIdStr);
          if (scopedDocs.length > 0) {
            await restoreCollectionDocs({
              coll: mainDb.collection(collName),
              docs: scopedDocs,
              dropExisting,
              deleteFilter: { tenantId: targetTenant._id },
            });
            collectionsCount += 1;
            documentsCount += scopedDocs.length;
          }
        }
      }

      // Dedicated tenant database restore (Primary OR External Atlas cluster)
      const extBackupMeta = Array.isArray(backup.externalTenantBackups)
        ? backup.externalTenantBackups.find(
            (item) => String(item?.clientCode || "").toUpperCase() === cleanTenantCode,
          )
        : null;
      const effectiveDbName =
        targetTenant.storageMode === "DEDICATED" && targetTenant.databaseName
          ? getEffectiveTenantDatabaseName(targetTenant)
          : targetTenant.databaseName;
      const backupDbKey =
        (extBackupMeta?.dumpKey && backup.databases[extBackupMeta.dumpKey]
          ? extBackupMeta.dumpKey
          : null) ||
        (effectiveDbName && backup.databases[effectiveDbName]
          ? effectiveDbName
          : null) ||
        (targetTenant.databaseName && backup.databases[targetTenant.databaseName]
          ? targetTenant.databaseName
          : null);

      if (backupDbKey && backup.databases[backupDbKey]) {
        const target =
          targetTenant.storageMode === "DEDICATED"
            ? await openTenantBackupTarget(targetTenant)
            : { client, dbName: effectiveDbName, close: async () => {} };
        try {
          const tDb = target.client.db(target.dbName);
          restoredDbNames.push(target.dbName);

          for (const [collName, collData] of Object.entries(backup.databases[backupDbKey])) {
            if (!collName || collName.startsWith("system.")) continue;
            const docs = Array.isArray(collData?.documents)
              ? collData.documents
              : Array.isArray(collData)
                ? collData
                : [];
            const indexes = Array.isArray(collData?.indexes) ? collData.indexes : [];

            await restoreCollectionDocs({
              coll: tDb.collection(collName),
              docs,
              indexes,
              dropExisting,
              isProtected: PROTECTED_RESTORE_COLLECTIONS.has(collName),
            });
            collectionsCount += 1;
            documentsCount += docs.length;
          }
        } finally {
          await target.close();
        }
      }
    } else {
      // Full cluster (or selected targetDatabases) restore
      const allowedDbs =
        Array.isArray(targetDatabases) && targetDatabases.length > 0
          ? new Set(targetDatabases)
          : null;

      const externalBackupMetaMap = new Map(
        (Array.isArray(backup.externalTenantBackups) ? backup.externalTenantBackups : [])
          .filter((item) => item?.dumpKey)
          .map((item) => [item.dumpKey, item]),
      );

      // Restore primary cluster DBs first so Tenant registry docs exist before external DBs restore
      const dbEntries = Object.entries(backup.databases).sort(([a], [b]) => {
        const aExt = externalBackupMetaMap.has(a) ? 1 : 0;
        const bExt = externalBackupMetaMap.has(b) ? 1 : 0;
        return aExt - bExt;
      });

      for (const [dbName, collectionsMap] of dbEntries) {
        if (!dbName || SYSTEM_DBS.has(dbName)) continue;
        if (allowedDbs && !allowedDbs.has(dbName)) continue;
        if (!collectionsMap || typeof collectionsMap !== "object") continue;

        const extMeta = externalBackupMetaMap.get(dbName);
        let targetClient = client;
        let targetDbName = dbName;
        let closeTarget = async () => {};

        if (extMeta?.clientCode) {
          const extTenant = await Tenant.findOne({ clientCode: extMeta.clientCode })
            .select("+externalMongoUriEncrypted")
            .lean();
          if (extTenant?.databaseTarget === "EXTERNAL_ATLAS") {
            const target = await openTenantBackupTarget(extTenant);
            targetClient = target.client;
            targetDbName = target.dbName;
            closeTarget = target.close;
          }
        }

        try {
          const db = targetClient.db(targetDbName);
          restoredDbNames.push(targetDbName);

          for (const [collName, collData] of Object.entries(collectionsMap)) {
            if (!collName || collName.startsWith("system.")) continue;

            const docs = Array.isArray(collData?.documents)
              ? collData.documents
              : Array.isArray(collData)
                ? collData
                : [];
            const indexes = Array.isArray(collData?.indexes) ? collData.indexes : [];

            await restoreCollectionDocs({
              coll: db.collection(collName),
              docs,
              indexes,
              dropExisting,
              isProtected: PROTECTED_RESTORE_COLLECTIONS.has(collName),
            });
            collectionsCount += 1;
            documentsCount += docs.length;
          }
        } finally {
          await closeTarget();
        }
      }
    }

    const completedAt = new Date();
    const updated = await DatabaseBackupLog.findByIdAndUpdate(
      log._id,
      {
        $set: {
          status: "SUCCESS",
          databasesCount: restoredDbNames.length,
          databaseNames: restoredDbNames,
          collectionsCount,
          documentsCount,
          sizeBytes: buffer.length,
          durationMs: completedAt.getTime() - startedAt.getTime(),
          completedAt,
        },
      },
      { new: true },
    ).lean();

    return updated;
  } catch (error) {
    await DatabaseBackupLog.findByIdAndUpdate(log._id, {
      $set: {
        status: "FAILED",
        error: error?.message || "Restore failed",
        durationMs: Date.now() - startedAt.getTime(),
        completedAt: new Date(),
      },
    }).catch(() => {});
    throw error;
  } finally {
    activeOperation = null;
  }
};

const restoreFromB2 = async ({
  s3Key,
  dropExisting = false,
  targetDatabases = null,
  tenantCode = "",
  triggeredBy = "developer",
}) => {
  if (!s3Key) {
    const err = new Error("Backup key (s3Key) is required");
    err.statusCode = 400;
    throw err;
  }
  const cfg = await resolveBackupConfig();
  const buffer = await b2.getObject({
    endpoint: cfg.endpoint,
    region: cfg.region,
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    bucketName: cfg.bucketName,
    key: s3Key,
  });

  return restoreFromBuffer({
    buffer,
    sourceLabel: s3Key,
    dropExisting,
    targetDatabases,
    tenantCode,
    triggeredBy,
  });
};

const listBackupsAndLogs = async () => {
  const cfg = await resolveBackupConfig();
  let remoteFiles = [];
  let remoteError = "";

  if (cfg.accessKeyId && cfg.secretAccessKey) {
    try {
      remoteFiles = await b2.listObjects({
        endpoint: cfg.endpoint,
        region: cfg.region,
        accessKeyId: cfg.accessKeyId,
        secretAccessKey: cfg.secretAccessKey,
        bucketName: cfg.bucketName,
        prefix: cfg.keyPrefix,
        maxKeys: 200,
      });
    } catch (e) {
      remoteError = e?.message || "Unable to list Backblaze B2 objects";
    }
  }

  const [logs, tenants] = await Promise.all([
    DatabaseBackupLog.find({}).sort({ createdAt: -1 }).limit(40).lean(),
    listTenantsForBackup(),
  ]);

  return {
    config: toPublicAdminConfig(cfg),
    remoteFiles,
    remoteError,
    logs,
    tenants,
    activeOperation,
  };
};

const listTenantBackupsAndLogs = async ({ tenant }) => {
  const cleanCode = String(tenant?.clientCode || "").trim().toUpperCase();
  const cfg = await resolveBackupConfig();
  const tenantPrefix = `${cfg.keyPrefix}tenants/${cleanCode}/`;
  let snapshots = [];
  let remoteError = "";

  if (cfg.accessKeyId && cfg.secretAccessKey) {
    try {
      const all = await b2.listObjects({
        endpoint: cfg.endpoint,
        region: cfg.region,
        accessKeyId: cfg.accessKeyId,
        secretAccessKey: cfg.secretAccessKey,
        bucketName: cfg.bucketName,
        prefix: cfg.keyPrefix,
        maxKeys: 200,
      });
      // Include this tenant's own snapshots + full nightly snapshots (which also contain this tenant)
      snapshots = all
        .filter(
          (obj) =>
            obj.key.startsWith(tenantPrefix) ||
            !obj.key.includes(`${cfg.keyPrefix}tenants/`),
        )
        .map((obj) => ({
          key: obj.key,
          fileName: obj.fileName,
          lastModified: obj.lastModified,
          sizeBytes: obj.sizeBytes,
          scope: obj.key.startsWith(tenantPrefix) ? "TENANT" : "FULL",
          canDownload: obj.key.startsWith(tenantPrefix),
        }));
    } catch (e) {
      remoteError = e?.message || "Unable to load snapshots from backup storage";
    }
  }

  const logs = await DatabaseBackupLog.find({
    $or: [
      { tenantCode: cleanCode },
      { scope: "FULL", backupType: { $in: ["AUTO_NIGHTLY", "MANUAL"] }, status: "SUCCESS" },
    ],
  })
    .sort({ createdAt: -1 })
    .limit(25)
    .select("backupType scope tenantCode status fileName databasesCount documentsCount sizeBytes durationMs completedAt startedAt error")
    .lean();

  return {
    tenant: {
      clientCode: cleanCode,
      businessName: tenant?.businessName || "",
      storageMode: tenant?.storageMode || "DEDICATED",
    },
    snapshots,
    remoteError,
    logs,
    configured: Boolean(cfg.accessKeyId && cfg.secretAccessKey),
    scheduleTimeIST: `${String(cfg.scheduleHourIST % 12 || 12).padStart(2, "0")}:${String(cfg.scheduleMinuteIST).padStart(2, "0")} ${cfg.scheduleHourIST >= 12 ? "PM" : "AM"} IST`,
  };
};

const downloadBackupFromB2 = async (s3Key) => {
  const cfg = await resolveBackupConfig();
  const buffer = await b2.getObject({
    endpoint: cfg.endpoint,
    region: cfg.region,
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    bucketName: cfg.bucketName,
    key: s3Key,
  });
  return {
    fileName: String(s3Key).split("/").pop() || "truebill-backup.ejson.gz",
    buffer,
  };
};

const deleteBackupFromB2 = async (s3Key) => {
  const cfg = await resolveBackupConfig();
  await b2.deleteObject({
    endpoint: cfg.endpoint,
    region: cfg.region,
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    bucketName: cfg.bucketName,
    key: s3Key,
  });
  return { deleted: true, s3Key };
};

const getPublicBackupStatus = async () => {
  const [cfgDoc, lastSuccess, lastAttempt] = await Promise.all([
    BackupConfig.findOne({ key: "default" })
      .select("enabled scheduleHourIST scheduleMinuteIST")
      .lean(),
    DatabaseBackupLog.findOne({
      backupType: { $in: ["AUTO_NIGHTLY", "MANUAL"] },
      status: "SUCCESS",
    })
      .sort({ completedAt: -1, createdAt: -1 })
      .select("completedAt createdAt sizeBytes databasesCount backupType fileName")
      .lean(),
    DatabaseBackupLog.findOne({
      backupType: { $in: ["AUTO_NIGHTLY", "MANUAL"] },
    })
      .sort({ createdAt: -1 })
      .select("status completedAt createdAt")
      .lean(),
  ]);

  const hour = Number.isInteger(cfgDoc?.scheduleHourIST) ? cfgDoc.scheduleHourIST : 2;
  const minute = Number.isInteger(cfgDoc?.scheduleMinuteIST) ? cfgDoc.scheduleMinuteIST : 0;
  const scheduleEnabled = cfgDoc?.enabled !== false;

  const ampm = hour >= 12 ? "PM" : "AM";
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  const scheduleTimeIST = `${String(h12).padStart(2, "0")}:${String(minute).padStart(2, "0")} ${ampm} IST`;

  return {
    lastBackupAt: lastSuccess?.completedAt || lastSuccess?.createdAt || null,
    lastBackupStatus: lastAttempt?.status || (lastSuccess ? "SUCCESS" : "NONE"),
    lastBackupType: lastSuccess?.backupType || null,
    lastBackupSizeBytes: lastSuccess?.sizeBytes || 0,
    databasesCount: lastSuccess?.databasesCount || 0,
    scheduleEnabled,
    scheduleTimeIST,
    isRunning: activeOperation === "backup",
  };
};

module.exports = {
  getIstNowParts,
  resolveBackupConfig,
  saveBackupConfig,
  testBackupConnection,
  listTenantsForBackup,
  runFullBackup,
  runTenantBackup,
  restoreFromBuffer,
  restoreFromB2,
  listBackupsAndLogs,
  listTenantBackupsAndLogs,
  downloadBackupFromB2,
  deleteBackupFromB2,
  getPublicBackupStatus,
};
