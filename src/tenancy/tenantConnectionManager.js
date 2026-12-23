const mongoose = require("mongoose");

const { assertTenantDatabaseName } = require("./tenantDatabaseNames");
const {
  decryptTenantSecret,
  validateMongoConnectionUri,
  redactMongoHost,
} = require("../utils/tenantSecretCrypto");

const RESERVED_SYSTEM_DBS = new Set(["admin", "config", "local"]);

// Active connection pools for EXTERNAL_ATLAS tenants keyed by "<tenantId>:<dbName>"
const externalConnections = new Map();
const externalConnectPromises = new Map();

const createError = (message, statusCode = 503) => {
  const error = new Error(message);

  error.statusCode = statusCode;

  return error;
};

const getDatabaseTarget = (tenant) =>
  tenant?.databaseTarget === "EXTERNAL_ATLAS" ? "EXTERNAL_ATLAS" : "PRIMARY";

const getEffectiveTenantDatabaseName = (tenant) => {
  const canonicalDatabaseName = assertTenantDatabaseName({
    databaseKey: tenant.databaseKey,
    databaseName: tenant.databaseName,
  });

  if (getDatabaseTarget(tenant) === "EXTERNAL_ATLAS") {
    const customDbName = String(tenant?.externalDatabaseName || "").trim();
    if (customDbName) {
      if (RESERVED_SYSTEM_DBS.has(customDbName.toLowerCase())) {
        throw createError("Invalid external tenant database target", 409);
      }
      return customDbName;
    }
  }

  return canonicalDatabaseName;
};

const buildExternalCacheKey = (tenant, dbName) =>
  `${String(tenant._id)}:${dbName}`;

const assertFeatureEnabled = () => {
  if (process.env.TENANT_DATABASES_ENABLED !== "true") {
    throw createError("Dedicated tenant databases are not enabled");
  }
};

const getMainConnection = () => {
  const connection = mongoose.connection;

  if (connection.readyState !== 1 || !connection.db) {
    throw createError("Main database connection is unavailable");
  }

  return connection;
};

const getConnection = (tenant) => {
  if (!tenant?._id || !mongoose.isObjectIdOrHexString(tenant._id)) {
    throw createError("A valid tenant context is required", 400);
  }

  if (tenant.isActive === false) {
    throw createError("Tenant is inactive", 403);
  }

  if (["suspended", "cancelled"].includes(tenant.status)) {
    throw createError("Tenant access is disabled", 403);
  }

  if (tenant.storageMode !== "DEDICATED") {
    throw createError("Tenant is not configured for dedicated storage", 409);
  }

  let databaseName;

  try {
    databaseName = getEffectiveTenantDatabaseName(tenant);
  } catch (error) {
    throw createError(error.message, 409);
  }

  if (getDatabaseTarget(tenant) === "EXTERNAL_ATLAS") {
    const cacheKey = buildExternalCacheKey(tenant, databaseName);
    const externalConnection = externalConnections.get(cacheKey);

    if (
      !externalConnection ||
      externalConnection.readyState !== 1 ||
      !externalConnection.db
    ) {
      throw createError(
        "External tenant Atlas database connection is not ready yet",
        503,
      );
    }

    return externalConnection;
  }

  const mainConnection = getMainConnection();

  if (
    databaseName === mainConnection.name ||
    RESERVED_SYSTEM_DBS.has(databaseName)
  ) {
    throw createError("Invalid tenant database target", 409);
  }

  return mainConnection.useDb(databaseName, {
    useCache: true,
  });
};

const resolveEncryptedExternalUri = async (tenant) => {
  if (
    tenant?.externalMongoUriEncrypted &&
    typeof tenant.externalMongoUriEncrypted === "string"
  ) {
    return tenant.externalMongoUriEncrypted;
  }

  // Lazy-require to avoid circular dependency with models
  const Tenant = require("../models/Tenant");
  const doc = await Tenant.findById(tenant._id)
    .select("+externalMongoUriEncrypted")
    .lean();

  return doc?.externalMongoUriEncrypted || "";
};

const openExternalConnection = async ({ uri, dbName }) => {
  const cleanUri = validateMongoConnectionUri(uri);
  const connection = mongoose.createConnection(cleanUri, {
    dbName,
    maxPoolSize: 10,
    serverSelectionTimeoutMS: 12000,
    socketTimeoutMS: 45000,
  });

  try {
    await connection.asPromise();
    if (!connection.db) {
      throw new Error("External MongoDB connection opened without db handle");
    }
    return connection;
  } catch (error) {
    await connection.close().catch(() => {});
    throw error;
  }
};

/**
 * Ensures the tenant's database connection is warmed & ready before synchronous
 * getReadyTenantConnection() / getProvisioningConnection() calls execute.
 * No-op for PRIMARY-cluster tenants once the main Mongoose pool is open.
 */
const ensureTenantConnection = async (tenant) => {
  assertFeatureEnabled();

  if (!tenant?._id || !mongoose.isObjectIdOrHexString(tenant._id)) {
    throw createError("A valid tenant context is required", 400);
  }

  if (tenant.isActive === false) {
    throw createError("Tenant is inactive", 403);
  }

  if (["suspended", "cancelled"].includes(tenant.status)) {
    throw createError("Tenant access is disabled", 403);
  }

  if (tenant.storageMode !== "DEDICATED") {
    return null;
  }

  const target = getDatabaseTarget(tenant);
  if (target !== "EXTERNAL_ATLAS") {
    return getMainConnection();
  }

  let databaseName;
  try {
    databaseName = getEffectiveTenantDatabaseName(tenant);
  } catch (error) {
    throw createError(error.message, 409);
  }

  const cacheKey = buildExternalCacheKey(tenant, databaseName);
  const existing = externalConnections.get(cacheKey);
  if (existing && existing.readyState === 1 && existing.db) {
    return existing;
  }

  if (existing && (existing.readyState === 0 || existing.readyState === 3)) {
    externalConnections.delete(cacheKey);
    await existing.close().catch(() => {});
  }

  if (externalConnectPromises.has(cacheKey)) {
    return externalConnectPromises.get(cacheKey);
  }

  const connectPromise = (async () => {
    const encryptedUri = await resolveEncryptedExternalUri(tenant);
    if (!encryptedUri) {
      throw createError(
        "External MongoDB Atlas connection string is missing for this tenant",
        503,
      );
    }

    let plainUri;
    try {
      plainUri = decryptTenantSecret(encryptedUri);
    } catch {
      throw createError(
        "External MongoDB Atlas credentials could not be decrypted",
        500,
      );
    }

    const conn = await openExternalConnection({
      uri: plainUri,
      dbName: databaseName,
    });

    conn.on("disconnected", () => {
      if (externalConnections.get(cacheKey) === conn) {
        externalConnections.delete(cacheKey);
      }
    });

    conn.on("error", (err) => {
      console.error(
        `[TenantExternalDB] Connection error for ${tenant.clientCode || tenant._id}:`,
        err?.message || err,
      );
    });

    externalConnections.set(cacheKey, conn);
    return conn;
  })().finally(() => {
    externalConnectPromises.delete(cacheKey);
  });

  externalConnectPromises.set(cacheKey, connectPromise);
  return connectPromise;
};

/**
 * Tests connectivity, replica-set transaction readiness, and existing collection
 * count on a candidate external MongoDB Atlas cluster before provisioning a tenant.
 */
const testExternalMongoConnection = async ({ uri, dbName = "" } = {}) => {
  const cleanUri = validateMongoConnectionUri(uri);
  const host = redactMongoHost(cleanUri);
  const probeDbName =
    String(dbName || "").trim() || "trustiq_tenant_connection_test";

  if (RESERVED_SYSTEM_DBS.has(probeDbName.toLowerCase())) {
    throw createError("Cannot test against a MongoDB system database", 400);
  }

  const testConn = await openExternalConnection({
    uri: cleanUri,
    dbName: probeDbName,
  });

  try {
    await testConn.db.admin().ping();

    let hello = null;
    try {
      hello = await testConn.db.admin().command({ hello: 1 });
    } catch {
      hello = await testConn.db.admin().command({ isMaster: 1 }).catch(() => null);
    }

    const isReplicaSet = Boolean(hello?.setName || hello?.msg === "isdbgrid");
    let existingCollectionCount = 0;

    if (dbName) {
      const cols = await testConn.db
        .listCollections({}, { nameOnly: true })
        .toArray();
      existingCollectionCount = cols.filter(
        (c) => c?.name && !c.name.startsWith("system."),
      ).length;
    }

    return {
      connected: true,
      host,
      databaseName: dbName || null,
      isReplicaSet,
      replicaSet: hello?.setName || null,
      existingCollectionCount,
    };
  } finally {
    await testConn.close().catch(() => {});
  }
};

const closeExternalTenantConnection = async (tenant) => {
  if (!tenant?._id) return;
  const prefix = `${String(tenant._id)}:`;
  for (const [key, conn] of externalConnections.entries()) {
    if (key.startsWith(prefix)) {
      externalConnections.delete(key);
      await conn.close().catch(() => {});
    }
  }
};

const warmAllExternalTenantConnections = async () => {
  if (process.env.TENANT_DATABASES_ENABLED !== "true") return;
  const Tenant = require("../models/Tenant");
  const externalTenants = await Tenant.find({
    databaseTarget: "EXTERNAL_ATLAS",
    storageMode: "DEDICATED",
    provisioningStatus: "READY",
    isActive: true,
  })
    .select("+externalMongoUriEncrypted")
    .lean();

  if (!externalTenants.length) return;

  const results = await Promise.allSettled(
    externalTenants.map((tenant) => ensureTenantConnection(tenant)),
  );

  results.forEach((res, idx) => {
    const t = externalTenants[idx];
    if (res.status === "fulfilled") {
      console.info(
        `[TenantExternalDB] Connected external Atlas cluster for ${t.clientCode} (${t.externalMongoHost})`,
      );
    } else {
      console.warn(
        `[TenantExternalDB] Could not pre-warm external Atlas for ${t.clientCode}:`,
        res.reason?.message || res.reason,
      );
    }
  });
};

const getReadyTenantConnection = (tenant) => {
  assertFeatureEnabled();

  if (tenant?.provisioningStatus !== "READY") {
    throw createError("Tenant database is not ready", 409);
  }

  return getConnection(tenant);
};

const getProvisioningConnection = (tenant) => {
  assertFeatureEnabled();

  if (tenant?.provisioningStatus !== "PROVISIONING") {
    throw createError("Tenant is not in provisioning state", 409);
  }

  return getConnection(tenant);
};

module.exports = {
  getReadyTenantConnection,
  getProvisioningConnection,
  ensureTenantConnection,
  testExternalMongoConnection,
  closeExternalTenantConnection,
  warmAllExternalTenantConnections,
  getEffectiveTenantDatabaseName,
};
