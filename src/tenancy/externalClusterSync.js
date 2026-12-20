const mongoose = require("mongoose");
const Tenant = require("../models/Tenant");
const User = require("../models/User");
const Menu = require("../models/Menu");
const { ensureTenantConnection } = require("./tenantConnectionManager");

const isExternalAtlasTenant = (tenant) =>
  Boolean(
    tenant &&
      tenant.storageMode === "DEDICATED" &&
      tenant.databaseTarget === "EXTERNAL_ATLAS",
  );

const ensureRegistryIndexes = async (extMainDb) => {
  await Promise.allSettled([
    extMainDb.collection("users").createIndex({ email: 1 }, { unique: true }),
    extMainDb.collection("users").createIndex({ tenantId: 1, isActive: 1 }),
    extMainDb.collection("tenants").createIndex({ clientCode: 1 }, { unique: true }),
    extMainDb.collection("menus").createIndex({
      appCode: 1,
      isActive: 1,
      groupOrder: 1,
      order: 1,
    }),
  ]);
};

/**
 * Mirrors central `truebill` registry essentials (`menus`, `users` including developer/support
 * + tenant users, `tenants`, `counters`, and `messagingsettings`) onto an external Atlas cluster's
 * `truebill` database so the external cluster stays self-contained even if the main DB resets.
 */
const syncTenantExternalClusterRegistry = async (tenantOrId) => {
  if (process.env.TENANT_DATABASES_ENABLED !== "true") {
    return { skipped: true, reason: "TENANT_DATABASES_ENABLED is not true" };
  }

  const tenantId = tenantOrId?._id || tenantOrId;
  if (!tenantId || !mongoose.isObjectIdOrHexString(tenantId)) {
    return { skipped: true, reason: "Invalid tenantId" };
  }

  const tenant = await Tenant.findById(tenantId)
    .select("+externalMongoUriEncrypted")
    .lean();

  if (!tenant || tenant.isActive !== true || !isExternalAtlasTenant(tenant)) {
    return { skipped: true, reason: "Tenant is not an active EXTERNAL_ATLAS tenant" };
  }

  const extConn = await ensureTenantConnection(tenant);
  if (!extConn) {
    return { skipped: true, reason: "External connection unavailable" };
  }

  const mainDbName = mongoose.connection.name || "truebill";
  const extMainDbName =
    String(process.env.EXTERNAL_MIRROR_MAIN_DB || "").trim() || mainDbName;
  const extMainDb = extConn.getClient().db(extMainDbName);

  await ensureRegistryIndexes(extMainDb);

  // 1. Sync Menus
  const allMenus = await Menu.find({}).lean();
  if (allMenus.length > 0) {
    const menuOps = allMenus.map((menu) => {
      const { _id, ...rest } = menu;
      return {
        updateOne: {
          filter: {
            appCode: rest.appCode,
            group: rest.group,
            label: rest.label,
          },
          update: {
            $set: rest,
            $setOnInsert: { _id },
          },
          upsert: true,
        },
      };
    });
    await extMainDb.collection("menus").bulkWrite(menuOps, { ordered: false });
  }

  // 2. Sync Developer/Support accounts (plus any legacy central users belonging to this tenant)
  // Note: Newly created tenant users live directly in `<externalCluster>.trustiq_tenant_<key>.users`.
  const usersToSync = await User.find({
    $or: [
      { platformRole: { $in: ["developer", "support"] } },
      { tenantId: tenant._id },
      { primaryTenantId: tenant._id },
      { "tenants.tenantId": tenant._id },
    ],
  })
    .select("+password")
    .lean();

  if (usersToSync.length > 0) {
    const userOps = usersToSync.map((userDoc) => {
      const { _id, ...rest } = userDoc;
      return {
        updateOne: {
          filter: { email: rest.email },
          update: {
            $set: rest,
            $setOnInsert: { _id },
          },
          upsert: true,
        },
      };
    });
    await extMainDb.collection("users").bulkWrite(userOps, { ordered: false });
  }

  // 3. Sync Tenant Registry Document
  {
    const { _id, ...tenantRest } = tenant;
    await extMainDb.collection("tenants").updateOne(
      { clientCode: tenantRest.clientCode },
      {
        $set: tenantRest,
        $setOnInsert: { _id },
      },
      { upsert: true },
    );
  }

  // 4. Sync Platform & Tenant Counters from main `truebill.counters`
  try {
    const mainDb = mongoose.connection.db;
    if (mainDb) {
      const counterDocs = await mainDb
        .collection("counters")
        .find({
          $or: [
            { _id: /PLATFORM/i },
            { tenantId: tenant._id },
            { scope: "PLATFORM" },
          ],
        })
        .toArray();

      if (counterDocs.length > 0) {
        const counterOps = counterDocs.map((c) => {
          const { _id, ...rest } = c;
          return {
            updateOne: {
              filter: { _id },
              update: { $set: rest },
              upsert: true,
            },
          };
        });
        await extMainDb.collection("counters").bulkWrite(counterOps, { ordered: false });
      }

      const msgDocs = await mainDb
        .collection("messagingsettings")
        .find({ tenantId: tenant._id })
        .toArray();

      if (msgDocs.length > 0) {
        const msgOps = msgDocs.map((m) => {
          const { _id, ...rest } = m;
          return {
            updateOne: {
              filter: { tenantId: tenant._id },
              update: { $set: rest, $setOnInsert: { _id } },
              upsert: true,
            },
          };
        });
        await extMainDb
          .collection("messagingsettings")
          .bulkWrite(msgOps, { ordered: false });
      }
    }
  } catch (counterErr) {
    console.warn(
      `[ExternalClusterSync] Non-fatal counter/settings sync warning for ${tenant.clientCode}:`,
      counterErr?.message || counterErr,
    );
  }

  return {
    synced: true,
    clientCode: tenant.clientCode,
    databaseName: extMainDbName,
    menusCount: allMenus.length,
    usersCount: usersToSync.length,
  };
};

const syncAllExternalClustersRegistry = async () => {
  if (process.env.TENANT_DATABASES_ENABLED !== "true") return [];

  const externalTenants = await Tenant.find({
    databaseTarget: "EXTERNAL_ATLAS",
    storageMode: "DEDICATED",
    provisioningStatus: "READY",
    isActive: true,
  })
    .select("_id clientCode")
    .lean();

  if (!externalTenants.length) return [];

  const results = await Promise.allSettled(
    externalTenants.map((t) => syncTenantExternalClusterRegistry(t._id)),
  );

  results.forEach((res, idx) => {
    const code = externalTenants[idx]?.clientCode;
    if (res.status === "fulfilled") {
      console.info(
        `[ExternalClusterSync] Synced truebill registry (menus: ${res.value?.menusCount ?? 0}, users: ${res.value?.usersCount ?? 0}) for ${code}`,
      );
    } else {
      console.warn(
        `[ExternalClusterSync] Registry sync warning for ${code}:`,
        res.reason?.message || res.reason,
      );
    }
  });

  return results;
};

module.exports = {
  syncTenantExternalClusterRegistry,
  syncAllExternalClustersRegistry,
};
