const mongoose = require("mongoose");
const CentralUser = require("../models/User");
const Tenant = require("../models/Tenant");
const {
  ensureTenantConnection,
} = require("./tenantConnectionManager");

const isDedicatedReadyOrProvisioning = (tenant) =>
  Boolean(
    tenant &&
      tenant.isActive === true &&
      tenant.storageMode === "DEDICATED" &&
      ["READY", "PROVISIONING"].includes(tenant.provisioningStatus) &&
      process.env.TENANT_DATABASES_ENABLED === "true",
  );

/**
 * Registers/returns the User model bound directly to a dedicated tenant's own DB (`trustiq_tenant_<key>.users`).
 * Ensures essential user lookup indexes exist on that tenant DB.
 */
const getTenantUserModelForConnection = async (connection) => {
  if (!connection || typeof connection.model !== "function") {
    return null;
  }

  if (connection.models.User) {
    return connection.models.User;
  }

  const clonedSchema = CentralUser.schema.clone();
  clonedSchema.set("autoCreate", true);
  clonedSchema.set("autoIndex", false);

  const TenantUser = connection.model("User", clonedSchema, "users");
  await Promise.allSettled([
    TenantUser.collection.createIndex({ email: 1 }, { unique: true }),
    TenantUser.collection.createIndex({ phone: 1 }, { sparse: true }),
    TenantUser.collection.createIndex({ tenantId: 1, email: 1 }),
    TenantUser.collection.createIndex({ tenantId: 1, isActive: 1 }),
  ]).catch(() => {});

  return TenantUser;
};

const getTenantUserModelForTenant = async (tenantOrId) => {
  const tenant =
    typeof tenantOrId === "object" && tenantOrId?._id
      ? tenantOrId
      : mongoose.isObjectIdOrHexString(tenantOrId)
        ? await Tenant.findById(tenantOrId).select("+externalMongoUriEncrypted").lean()
        : null;

  if (!isDedicatedReadyOrProvisioning(tenant)) {
    return null;
  }

  const connection = await ensureTenantConnection(tenant);
  if (!connection) {
    return null;
  }

  return getTenantUserModelForConnection(connection);
};

const getReadyDedicatedTenants = async () =>
  Tenant.find({
    isActive: true,
    storageMode: "DEDICATED",
    provisioningStatus: "READY",
  })
    .select("+externalMongoUriEncrypted")
    .lean();

const applyQueryOpts = (query, { select = "", lean = false } = {}) => {
  let q = query;
  if (select) q = q.select(select);
  if (lean) q = q.lean();
  return q;
};

const findUserByIdAcrossDbs = async (
  userId,
  tenantIdHint = null,
  { select = "", lean = false } = {},
) => {
  if (!userId || !mongoose.isObjectIdOrHexString(userId)) {
    return null;
  }

  const centralUser = await applyQueryOpts(CentralUser.findById(userId), {
    select,
    lean,
  });
  if (centralUser) {
    let hintTenant = null;
    const tId = tenantIdHint || centralUser.tenantId || centralUser.primaryTenantId;
    if (tId && mongoose.isObjectIdOrHexString(tId)) {
      hintTenant = await Tenant.findById(tId).lean();
    }
    return {
      user: centralUser,
      UserModel: CentralUser,
      tenant: hintTenant,
      inTenantDb: false,
    };
  }

  if (tenantIdHint && mongoose.isObjectIdOrHexString(tenantIdHint)) {
    try {
      const hintTenant = await Tenant.findById(tenantIdHint)
        .select("+externalMongoUriEncrypted")
        .lean();
      if (hintTenant && isDedicatedReadyOrProvisioning(hintTenant)) {
        const TenantUser = await getTenantUserModelForTenant(hintTenant);
        if (TenantUser) {
          const tUser = await applyQueryOpts(TenantUser.findById(userId), {
            select,
            lean,
          });
          if (tUser) {
            return {
              user: tUser,
              UserModel: TenantUser,
              tenant: hintTenant,
              inTenantDb: true,
            };
          }
        }
      }
    } catch {
      // Fall through to cluster scan
    }
  }

  if (process.env.TENANT_DATABASES_ENABLED === "true") {
    const tenants = await getReadyDedicatedTenants();
    for (const t of tenants) {
      if (tenantIdHint && String(t._id) === String(tenantIdHint)) continue;
      try {
        const TenantUser = await getTenantUserModelForTenant(t);
        if (!TenantUser) continue;
        const tUser = await applyQueryOpts(TenantUser.findById(userId), {
          select,
          lean,
        });
        if (tUser) {
          return {
            user: tUser,
            UserModel: TenantUser,
            tenant: t,
            inTenantDb: true,
          };
        }
      } catch {
        // Ignore temporarily unreachable external clusters during scan
      }
    }
  }

  return null;
};

const findUserForLoginAcrossDbs = async (inputId) => {
  const cleanInput = String(inputId || "").trim();
  const lower = cleanInput.toLowerCase();
  const queryConditions = [
    { email: lower },
    { username: lower },
    { clientCode: cleanInput.toUpperCase() },
  ];

  const cleanDigits = cleanInput.replace(/\D/g, "");
  if (cleanDigits.length >= 10) {
    queryConditions.push({ phone: cleanDigits.slice(-10) });
  }

  let preferredTenantId = null;
  const tenantByCode = await Tenant.findOne({
    clientCode: cleanInput.toUpperCase(),
    isActive: true,
  })
    .select("+externalMongoUriEncrypted")
    .lean();

  if (tenantByCode) {
    preferredTenantId = tenantByCode._id;
    queryConditions.push({ tenantId: tenantByCode._id });
    queryConditions.push({ primaryTenantId: tenantByCode._id });
    queryConditions.push({ "tenants.tenantId": tenantByCode._id });

    if (isDedicatedReadyOrProvisioning(tenantByCode)) {
      try {
        const TenantUser = await getTenantUserModelForTenant(tenantByCode);
        if (TenantUser) {
          const matchedInTarget = await TenantUser.findOne({
            $or: queryConditions,
          }).select("+password");
          if (matchedInTarget) {
            return {
              user: matchedInTarget,
              UserModel: TenantUser,
              tenant: tenantByCode,
              preferredTenantId,
              inTenantDb: true,
            };
          }
        }
      } catch {
        // Continue checking central and other DBs
      }
    }
  }

  const centralUser = await CentralUser.findOne({
    $or: queryConditions,
  }).select("+password");

  if (centralUser) {
    return {
      user: centralUser,
      UserModel: CentralUser,
      tenant: null,
      preferredTenantId,
      inTenantDb: false,
    };
  }

  if (process.env.TENANT_DATABASES_ENABLED === "true") {
    const tenants = await getReadyDedicatedTenants();
    for (const t of tenants) {
      if (tenantByCode && String(t._id) === String(tenantByCode._id)) continue;
      try {
        const TenantUser = await getTenantUserModelForTenant(t);
        if (!TenantUser) continue;
        const found = await TenantUser.findOne({
          $or: queryConditions,
        }).select("+password");
        if (found) {
          return {
            user: found,
            UserModel: TenantUser,
            tenant: t,
            preferredTenantId,
            inTenantDb: true,
          };
        }
      } catch {
        // Ignore temporarily unreachable external cluster
      }
    }
  }

  return {
    user: null,
    UserModel: CentralUser,
    tenant: null,
    preferredTenantId,
    inTenantDb: false,
  };
};

const isEmailTakenAcrossSystem = async (normalizedEmail, excludeUserId = null) => {
  const filter = excludeUserId
    ? { email: normalizedEmail, _id: { $ne: excludeUserId } }
    : { email: normalizedEmail };

  if (await CentralUser.exists(filter)) {
    return true;
  }

  if (process.env.TENANT_DATABASES_ENABLED === "true") {
    const tenants = await getReadyDedicatedTenants();
    for (const t of tenants) {
      try {
        const TenantUser = await getTenantUserModelForTenant(t);
        if (TenantUser && (await TenantUser.exists(filter))) {
          return true;
        }
      } catch {
        // Continue checking remaining tenants
      }
    }
  }

  return false;
};

const findTenantUserRecord = async (tenant, userId) => {
  const TenantUser = await getTenantUserModelForTenant(tenant);
  if (TenantUser) {
    const userInTenant = await TenantUser.findOne({
      _id: userId,
      tenantId: tenant._id,
      platformRole: "tenant",
    });
    if (userInTenant) {
      return { user: userInTenant, UserModel: TenantUser, inTenantDb: true };
    }
  }

  const centralUser = await CentralUser.findOne({
    _id: userId,
    tenantId: tenant._id,
    platformRole: "tenant",
  });
  if (centralUser) {
    return { user: centralUser, UserModel: CentralUser, inTenantDb: false };
  }

  return null;
};

const getTenantUsersCombined = async (tenant) => {
  const [centralUsers, TenantUser] = await Promise.all([
    CentralUser.find({
      tenantId: tenant._id,
      platformRole: "tenant",
    })
      .select("-password -refreshTokens -resetPasswordToken -resetPasswordExpires")
      .lean(),
    getTenantUserModelForTenant(tenant).catch(() => null),
  ]);

  const tenantDbUsers = TenantUser
    ? await TenantUser.find({
        tenantId: tenant._id,
        platformRole: "tenant",
      })
        .select("-password -refreshTokens -resetPasswordToken -resetPasswordExpires")
        .lean()
    : [];

  // Prefer tenant DB record over legacy central copy when ID/email matches
  const byEmail = new Map();
  for (const u of centralUsers) {
    byEmail.set(String(u.email || u._id).toLowerCase(), u);
  }
  for (const u of tenantDbUsers) {
    byEmail.set(String(u.email || u._id).toLowerCase(), u);
  }

  return Array.from(byEmail.values()).sort((a, b) => {
    const activeDiff = Number(Boolean(b.isActive)) - Number(Boolean(a.isActive));
    if (activeDiff !== 0) return activeDiff;
    return String(a.name || "").localeCompare(String(b.name || ""));
  });
};

const countTenantUsersCombined = async (tenant, extraFilter = {}) => {
  const users = await getTenantUsersCombined(tenant);
  return users.filter((u) => {
    if (extraFilter.isActive !== undefined && Boolean(u.isActive) !== Boolean(extraFilter.isActive)) {
      return false;
    }
    if (extraFilter.role && u.role !== extraFilter.role) {
      return false;
    }
    if (extraFilter.excludeUserId && String(u._id) === String(extraFilter.excludeUserId)) {
      return false;
    }
    return true;
  }).length;
};

const findUsersByPhoneAcrossDbs = async (local10) => {
  const phoneRegex = new RegExp(`${local10}$`);
  const results = [];
  const seenKeys = new Set();

  const appendUser = (userObj, tenantDoc) => {
    const key = String(userObj.email || userObj._id).toLowerCase();
    if (seenKeys.has(key)) return;
    seenKeys.add(key);

    if (tenantDoc && (!userObj.tenantId || typeof userObj.tenantId !== "object" || !userObj.tenantId.businessName)) {
      userObj.tenantId = {
        _id: tenantDoc._id,
        businessName: tenantDoc.businessName,
        clientCode: tenantDoc.clientCode,
        status: tenantDoc.status,
        isActive: tenantDoc.isActive,
        subscriptionPlan: tenantDoc.subscriptionPlan,
        subscriptionEnd: tenantDoc.subscriptionEnd,
      };
    }
    results.push(userObj);
  };

  // 1. Check tenant DBs first
  if (process.env.TENANT_DATABASES_ENABLED === "true") {
    const tenants = await getReadyDedicatedTenants();
    for (const t of tenants) {
      try {
        const TenantUser = await getTenantUserModelForTenant(t);
        if (!TenantUser) continue;

        let tUsers = await TenantUser.find({
          phone: { $regex: phoneRegex },
          isActive: true,
        }).lean();

        if (!tUsers.length && t.phone && phoneRegex.test(String(t.phone))) {
          tUsers = await TenantUser.find({
            tenantId: t._id,
            isActive: true,
          }).lean();
        }

        for (const u of tUsers) {
          appendUser(u, t);
        }
      } catch {
        // Ignore unavailable external clusters
      }
    }
  }

  // 2. Central fallback (Developers, Support, and legacy users)
  const centralMatches = await CentralUser.find({
    phone: { $regex: phoneRegex },
    isActive: true,
  })
    .populate("tenantId", "businessName clientCode status isActive subscriptionPlan subscriptionEnd")
    .lean();

  for (const u of centralMatches) {
    appendUser(u, null);
  }

  return results;
};

const findOneUserAcrossDbs = async (filter, { select = "" } = {}) => {
  const centralUser = await applyQueryOpts(CentralUser.findOne(filter), {
    select,
    lean: false,
  });
  if (centralUser) {
    return { user: centralUser, UserModel: CentralUser, tenant: null };
  }

  if (process.env.TENANT_DATABASES_ENABLED === "true") {
    const tenants = await getReadyDedicatedTenants();
    for (const t of tenants) {
      try {
        const TenantUser = await getTenantUserModelForTenant(t);
        if (!TenantUser) continue;
        const found = await applyQueryOpts(TenantUser.findOne(filter), {
          select,
          lean: false,
        });
        if (found) {
          return { user: found, UserModel: TenantUser, tenant: t };
        }
      } catch {
        // Continue checking
      }
    }
  }

  return null;
};

const getActiveAdminForTenant = async (tenant) => {
  if (isDedicatedReadyOrProvisioning(tenant)) {
    try {
      const TenantUser = await getTenantUserModelForTenant(tenant);
      if (TenantUser) {
        const tAdmin = await TenantUser.findOne({
          tenantId: tenant._id,
          role: "admin",
          isActive: true,
        }).lean();
        if (tAdmin) return tAdmin;
      }
    } catch {
      // Fallback to central
    }
  }

  return CentralUser.findOne({
    tenantId: tenant._id,
    role: "admin",
    isActive: true,
  }).lean();
};

const getActiveUsersForTenantIds = async (tenant) => {
  const combined = await getTenantUsersCombined(tenant);
  return combined.filter((u) => u.isActive !== false && u.isDeleted !== true);
};

module.exports = {
  getTenantUserModelForConnection,
  getTenantUserModelForTenant,
  findUserByIdAcrossDbs,
  findUserForLoginAcrossDbs,
  findOneUserAcrossDbs,
  isEmailTakenAcrossSystem,
  findTenantUserRecord,
  getTenantUsersCombined,
  countTenantUsersCombined,
  findUsersByPhoneAcrossDbs,
  getActiveAdminForTenant,
  getActiveUsersForTenantIds,
  getReadyDedicatedTenants,
};
