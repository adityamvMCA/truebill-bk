const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");

const User = require("../models/User");
const Tenant = require("../models/Tenant");
const otpService = require("../services/otpService");
const {
  findUserByIdAcrossDbs,
  findUserForLoginAcrossDbs,
} = require("../tenancy/tenantUserResolver");

const {
  getRolePermissions,
  getEffectiveUserPermissions,
} = require("../utils/permissions");

const {
  getEntitlements,
  serializeEntitlements,
} = require("../services/entitlements");

const fail = (res, status, message, extra = {}) =>
  res.status(status).json({
    success: false,
    message,
    ...extra,
  });

const DUMMY_HASH =
  "$2b$10$CwTycUXWue0Thq9StjUM0uJ8.Qe6Zc5Yw2cH3vC0v1o9m0o8m5q8a";

const publicUser = (user) => ({
  id: user._id,
  name: user.name,
  email: user.email,
  phone: user.phone || null,
  username: user.username,
  platformRole: user.platformRole,
  role: user.role,
  tenantId: user.tenantId,
  clientCode: user.clientCode,
  developerCode: user.developerCode,
  hasCustomPermissions: Boolean(user.hasCustomPermissions),
  tourCompleted: Boolean(user.tourCompleted),
  permissions: getEffectiveUserPermissions(user),
});

const TENANT_AUTH_SELECT =
  "businessName clientCode status isActive subscriptionPlan subscriptionStart subscriptionEnd features limits pageShortcuts";

const getTenantForAuth = async (tenantId, clientCode = null) => {
  if (tenantId) {
    const byId = await Tenant.findById(tenantId)
      .select(TENANT_AUTH_SELECT)
      .lean();
    if (byId) return byId;
  }

  const cleanCode = String(clientCode || "").trim().toUpperCase();
  if (cleanCode) {
    return Tenant.findOne({ clientCode: cleanCode, isActive: { $ne: false } })
      .select(TENANT_AUTH_SELECT)
      .lean();
  }

  return null;
};

const getAccessibleTenants = async (userId, userTenantId, fallbackClientCode = null) => {
  try {
    const resolved = await findUserByIdAcrossDbs(userId, userTenantId, { lean: true });
    const user = resolved?.user;
    if (!user) return [];

    const isPlatform = ["developer", "support"].includes(user.platformRole);
    if (isPlatform) {
      const list = await Tenant.find({ isActive: { $ne: false } })
        .select("businessName businessType clientCode status subscriptionPlan subscriptionEnd")
        .sort({ businessName: 1 })
        .limit(20)
        .lean();
      return list.map((b) => ({
        id: b._id,
        _id: b._id,
        businessName: b.businessName,
        clientCode: b.clientCode,
        status: b.status,
        subscriptionPlan: b.subscriptionPlan,
      }));
    }

    // Non-admin employees only get their single assigned company
    if (user.role !== "admin") {
      let assigned = null;
      const candidateTenantId = user.tenantId || userTenantId || resolved?.tenant?._id;
      if (candidateTenantId) {
        assigned = await Tenant.findOne({
          _id: candidateTenantId,
          isActive: { $ne: false },
        })
          .select("businessName businessType clientCode status subscriptionPlan subscriptionEnd parentTenantId")
          .lean();
      }
      if (!assigned) {
        const cleanCode = String(user.clientCode || fallbackClientCode || resolved?.tenant?.clientCode || "")
          .trim()
          .toUpperCase();
        if (cleanCode) {
          assigned = await Tenant.findOne({
            clientCode: cleanCode,
            isActive: { $ne: false },
          })
            .select("businessName businessType clientCode status subscriptionPlan subscriptionEnd parentTenantId")
            .lean();
        }
      }
      if (!assigned) return [];
      return [
        {
          id: assigned._id,
          _id: assigned._id,
          businessName: assigned.businessName,
          clientCode: assigned.clientCode,
          status: assigned.status,
          subscriptionPlan: assigned.subscriptionPlan,
          isSubCompany: Boolean(assigned.parentTenantId),
        },
      ];
    }

    // For Admin: determine root main company
    let rootTenantId = user.primaryTenantId ? String(user.primaryTenantId) : null;
    if (rootTenantId) {
      const exists = await Tenant.findById(rootTenantId).select("_id").lean();
      if (!exists) rootTenantId = null;
    }
    if (!rootTenantId) {
      const lookupId = user.tenantId || userTenantId || resolved?.tenant?._id;
      let currentT = lookupId
        ? await Tenant.findById(lookupId).select("_id parentTenantId").lean()
        : null;
      if (!currentT) {
        const cleanCode = String(user.clientCode || fallbackClientCode || resolved?.tenant?.clientCode || "")
          .trim()
          .toUpperCase();
        if (cleanCode) {
          currentT = await Tenant.findOne({ clientCode: cleanCode, isActive: { $ne: false } })
            .select("_id parentTenantId")
            .lean();
        }
      }
      rootTenantId = currentT?.parentTenantId
        ? String(currentT.parentTenantId)
        : currentT?._id
          ? String(currentT._id)
          : "";
    }

    if (!rootTenantId) return [];

    const memberSubcompanyIds = Array.isArray(user.tenants)
      ? user.tenants.map((t) => t.tenantId)
      : [];

    const list = await Tenant.find({
      $or: [
        { _id: rootTenantId },
        {
          parentTenantId: rootTenantId,
          $or: [
            { createdBy: userId },
            { _id: { $in: memberSubcompanyIds } },
          ],
        },
      ],
      isActive: { $ne: false },
    })
      .select("businessName businessType clientCode status subscriptionPlan subscriptionEnd parentTenantId")
      .sort({ createdAt: 1 })
      .lean();

    return list.map((b) => ({
      id: b._id,
      _id: b._id,
      businessName: b.businessName,
      clientCode: b.clientCode,
      status: b.status,
      subscriptionPlan: b.subscriptionPlan,
      isSubCompany: Boolean(b.parentTenantId),
    }));
  } catch {
    return [];
  }
};

const completeUserLogin = async (
  user,
  res,
  preferredTenantId = null,
  UserModel = User,
  resolvedTenant = null,
) => {
  if (!user.isActive) {
    return fail(res, 403, "User account is inactive");
  }

  let activeTenantId = preferredTenantId || user.tenantId || user.primaryTenantId || resolvedTenant?._id;
  let tenant = null;
  let subscription = null;

  if (activeTenantId || user.clientCode || resolvedTenant) {
    tenant = await getTenantForAuth(activeTenantId, user.clientCode || resolvedTenant?.clientCode);

    // If active tenant is inactive or not found, fallback to primaryTenantId
    if (
      (!tenant || tenant.isActive === false) &&
      user.primaryTenantId &&
      String(user.primaryTenantId) !== String(activeTenantId)
    ) {
      tenant = await getTenantForAuth(user.primaryTenantId, user.clientCode);
      activeTenantId = user.primaryTenantId;
    }

    // If resolved from a dedicated tenant DB (e.g. after main DB reset/re-provision), trust the matched active tenant
    if ((!tenant || tenant.isActive === false) && resolvedTenant && resolvedTenant.isActive !== false) {
      tenant =
        (await getTenantForAuth(resolvedTenant._id, resolvedTenant.clientCode)) ||
        resolvedTenant;
    }

    if (tenant && tenant.isActive !== false) {
      try {
        const entitlements = await getEntitlements(tenant);
        subscription = serializeEntitlements(entitlements);
      } catch (err) {
        console.warn("Entitlements evaluation warning:", err.message);
      }
    }
  }

  const effectiveTenantId = tenant ? tenant._id : (user.tenantId || null);
  const effectiveClientCode = tenant ? tenant.clientCode : (user.clientCode || null);

  const token = jwt.sign(
    {
      userId: user._id,
      platformRole: user.platformRole,
      role: user.role,
      tenantId: effectiveTenantId,
      clientCode: effectiveClientCode,
      developerCode: user.developerCode || null,
    },
    process.env.JWT_SECRET,
    {
      expiresIn: process.env.JWT_EXPIRES_IN || "24h",
    },
  );

  const TargetUserModel = UserModel || User;
  await TargetUserModel.updateOne(
    {
      _id: user._id,
    },
    {
      $set: {
        lastLoginAt: new Date(),
        ...(tenant
          ? {
              tenantId: tenant._id,
              ...(tenant.clientCode && !user.clientCode ? { clientCode: tenant.clientCode } : {}),
            }
          : {}),
      },
    },
  );

  const businesses = await getAccessibleTenants(
    user._id,
    effectiveTenantId,
    effectiveClientCode,
  );

  return res.json({
    success: true,
    message: "Login successful",
    token,
    user: {
      ...publicUser(user),
      tenantId: effectiveTenantId,
      clientCode: effectiveClientCode,
      tenant: tenant
        ? {
            id: tenant._id,
            businessName: tenant.businessName,
            clientCode: tenant.clientCode,
            status: tenant.status,
            subscriptionPlan: tenant.subscriptionPlan,
            subscriptionEnd: tenant.subscriptionEnd,
            pageShortcuts: Array.isArray(tenant.pageShortcuts) ? tenant.pageShortcuts : [],
          }
        : null,
      businesses,
    },
    subscription,
  });
};

const login = async (req, res) => {
  try {
    const { email, username, password } = req.body;
    const inputId = String(email || username || "").trim();

    if (!password || !inputId) {
      return fail(res, 400, "Email/Username/Client Code and password are required");
    }

    const resolved = await findUserForLoginAcrossDbs(inputId);
    const { user, UserModel, preferredTenantId, tenant: resolvedTenant } = resolved;

    const hash = user?.password || DUMMY_HASH;

    const passwordOk = await bcrypt.compare(String(password), hash);

    if (!user || !passwordOk) {
      return fail(res, 401, "Invalid credentials");
    }

    return completeUserLogin(user, res, preferredTenantId, UserModel, resolvedTenant);
  } catch (error) {
    console.error("Login error:", error);

    return fail(res, 500, "Login failed");
  }
};

const sendOtp = async (req, res) => {
  try {
    const { phone, userId } = req.body;

    if (!phone) {
      return fail(res, 400, "Registered mobile number is required");
    }

    const result = await otpService.requestOtp({ phone, userId });

    return res.json({
      success: true,
      ...result,
    });
  } catch (error) {
    console.error("sendOtp error:", error);
    return fail(res, 400, error.message || "Failed to send OTP");
  }
};

const verifyOtpLogin = async (req, res) => {
  try {
    const { phone, otp, userId } = req.body;

    if (!otp) {
      return fail(res, 400, "OTP code is required");
    }

    const { valid, user, UserModel, tenant: resolvedTenant } = await otpService.verifyOtp({ phone, otp, userId });

    if (!valid || !user) {
      return fail(res, 400, "Invalid verification request");
    }

    return completeUserLogin(user, res, null, UserModel, resolvedTenant);
  } catch (error) {
    console.error("verifyOtpLogin error:", error);
    return fail(res, 400, error.message || "OTP verification failed");
  }
};

const me = async (req, res) => {
  try {
    let tenant = null;

    let subscription = null;

    const headerTargetId =
      req.headers["x-tenant-id"] ||
      req.headers["x-selected-tenant-id"] ||
      null;
    const isPlatform = ["developer", "support"].includes(req.user.platformRole);
    const targetTenantId = headerTargetId || req.user.tenantId;

    if (targetTenantId) {
      tenant = await getTenantForAuth(
        targetTenantId,
        !headerTargetId ? req.user.clientCode : null,
      );
    }

    if (!tenant && !isPlatform) {
      tenant = await getTenantForAuth(req.user.tenantId, req.user.clientCode);
    }

    if (tenant) {
      const entitlements = await getEntitlements(tenant);
      subscription = serializeEntitlements(entitlements);
    }

    const userId = req.user.userId || req.user._id || req.user.id;
    const businesses = await getAccessibleTenants(
      userId,
      tenant?._id || targetTenantId,
      req.user.clientCode,
    );

    return res.json({
      success: true,
      user: {
        ...req.user,
        tenant: tenant
          ? {
              id: tenant._id,
              businessName: tenant.businessName,
              clientCode: tenant.clientCode,
              status: tenant.status,
              subscriptionPlan: tenant.subscriptionPlan,
              subscriptionEnd: tenant.subscriptionEnd,
              pageShortcuts: Array.isArray(tenant.pageShortcuts) ? tenant.pageShortcuts : [],
            }
          : null,
        businesses,
      },
      subscription,
    });
  } catch (error) {
    console.error("Me error:", error);

    return fail(res, 500, "Failed to load profile");
  }
};

const sendForgotPasswordOtp = async (req, res) => {
  try {
    const identifier = req.body?.identifier || req.body?.email || req.body?.phone;
    if (!identifier) {
      return fail(res, 400, "Email, username, or mobile number is required");
    }

    const result = await otpService.requestPasswordResetOtp({ identifier });
    return res.json(result);
  } catch (error) {
    console.error("sendForgotPasswordOtp error:", error);
    return fail(res, 400, error.message || "Failed to send password reset code");
  }
};

const resetPassword = async (req, res) => {
  try {
    const { identifier, userId, otp, newPassword } = req.body || {};
    await otpService.resetPasswordWithOtp({ identifier, userId, otp, newPassword });

    return res.json({
      success: true,
      message: "Password updated successfully. You can now sign in.",
    });
  } catch (error) {
    console.error("resetPassword error:", error);
    return fail(res, 400, error.message || "Failed to reset password");
  }
};

const completeTour = async (req, res) => {
  try {
    const userId = req.user.userId || req.user._id || req.user.id;
    if (!userId) {
      return fail(res, 401, "Unauthorized");
    }

    const resolved = await findUserByIdAcrossDbs(userId, req.user.tenantId || null);
    const TargetUserModel = resolved?.UserModel || User;

    await TargetUserModel.updateOne(
      { _id: userId },
      { $set: { tourCompleted: true } },
    );

    if (TargetUserModel !== User) {
      await User.updateOne(
        { _id: userId },
        { $set: { tourCompleted: true } },
      ).catch(() => {});
    }

    return res.json({
      success: true,
      tourCompleted: true,
    });
  } catch (error) {
    console.error("completeTour error:", error);
    return fail(res, 500, "Failed to update tour status");
  }
};

module.exports = {
  login,
  sendOtp,
  verifyOtpLogin,
  sendForgotPasswordOtp,
  resetPassword,
  me,
  completeTour,
};
