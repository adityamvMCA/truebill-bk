const bcrypt = require("bcrypt");
const User = require("../models/User");
const Tenant = require("../models/Tenant");
const WhatsAppSession = require("../models/WhatsAppSession");
const MessagingSettings = require("../models/MessagingSettings");
const {
  findUsersByPhoneAcrossDbs,
  findUserForLoginAcrossDbs,
} = require("../tenancy/tenantUserResolver");
const {
  ensureTenantConnection,
  getReadyTenantConnection,
} = require("../tenancy/tenantConnectionManager");
const { getTenantAccountingModels } = require("../tenancy/tenantAccountingModels");

const SESSION_DURATION_HOURS = 24 * 30; // 30 days for mobile-identified users

/**
 * Normalizes phone numbers to digits only (10-digit Indian numbers -> 91XXXXXXXXXX)
 */
function cleanPhone(rawPhone) {
  if (!rawPhone) return "";
  let digits = String(rawPhone).replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.length === 10) digits = "91" + digits;
  return digits;
}

const buildPhoneFormats = (digits) => {
  const last10 = digits.slice(-10);
  return {
    last10,
    formats: [
      digits,
      last10,
      `+91${last10}`,
      `91${last10}`,
      `+91 ${last10}`,
      `0${last10}`,
    ],
  };
};

async function resolveAdminUserIdForTenant(tenantId, fallbackUserId = null) {
  if (fallbackUserId) return fallbackUserId;
  try {
    const centralAdmin = await User.findOne({
      $or: [{ tenantId }, { primaryTenantId: tenantId }],
      isActive: { $ne: false },
      isDeleted: { $ne: true },
    })
      .sort({ role: 1, createdAt: 1 })
      .select("_id name")
      .lean();
    if (centralAdmin?._id) return centralAdmin._id;
  } catch {
    /* ignore */
  }
  return null;
}

async function listAccessibleTenants(digits) {
  const { last10, formats } = buildPhoneFormats(digits);
  const phoneMatches = last10.length === 10 ? await findUsersByPhoneAcrossDbs(last10) : [];
  const ownerTenants = await Tenant.find({
    $or: [{ phone: { $in: formats } }, { contactPhone: { $in: formats } }],
    isActive: true,
    isDeleted: { $ne: true },
  })
    .select("_id clientCode businessName")
    .lean();

  const map = new Map();
  for (const t of ownerTenants) {
    map.set(String(t._id), t);
  }
  for (const u of phoneMatches) {
    const tId = u.tenantId?._id || u.tenantId || u.primaryTenantId;
    if (tId && !map.has(String(tId))) {
      const t = await Tenant.findById(tId).select("_id clientCode businessName").lean();
      if (t) map.set(String(t._id), t);
    }
  }
  return [...map.values()];
}

/**
 * Automatically identifies Tenant, Role, and Identity directly from mobile number!
 * Roles: "ADMIN" | "CUSTOMER" | "SUPPLIER" | "GUEST"
 */
async function identifyTenantByPhone(rawPhone, businessPhoneId = null) {
  const digits = cleanPhone(rawPhone);
  if (!digits) return null;

  const { last10, formats } = buildPhoneFormats(digits);
  let resolvedTenant = null;

  // 1. If businessPhoneId belongs to a dedicated per-tenant WhatsApp setup, lock to that tenant
  if (businessPhoneId) {
    const settings = await MessagingSettings.findOne({
      "whatsapp.phoneNumberId": String(businessPhoneId).trim(),
      useDefaultNumber: { $ne: true },
      provider: { $ne: "truebill_default" },
    }).lean();

    if (settings?.tenantId) {
      resolvedTenant = await Tenant.findById(settings.tenantId)
        .select("+externalMongoUriEncrypted")
        .lean();
    }
  }

  const buildResult = (role, data) => ({
    authenticated: role !== "GUEST",
    role, // "ADMIN" | "CUSTOMER" | "SUPPLIER" | "GUEST"
    phone: digits,
    last10,
    tenantId: data.tenantId,
    tenantName: data.tenantName || "Business",
    clientCode: data.clientCode || "",
    userId: data.userId || null,
    userName: data.userName || "",
    customerId: data.customerId || null,
    customerName: data.customerName || "",
    customerCode: data.customerCode || "",
    supplierId: data.supplierId || null,
    supplierName: data.supplierName || "",
    supplierCode: data.supplierCode || "",
  });

  // 2. Check explicit active WhatsAppSession first (e.g. from `login:` or `switch <clientCode>`)
  const session = await WhatsAppSession.findOne({
    phone: digits,
    expiresAt: { $gt: new Date() },
  }).lean();

  if (session?.tenantId) {
    const sessionTenant = await Tenant.findById(session.tenantId).lean();
    if (
      sessionTenant &&
      (!resolvedTenant || String(resolvedTenant._id) === String(sessionTenant._id))
    ) {
      const uid = await resolveAdminUserIdForTenant(sessionTenant._id, session.userId);
      return buildResult("ADMIN", {
        tenantId: sessionTenant._id,
        tenantName: sessionTenant.businessName || session.tenantName,
        clientCode: sessionTenant.clientCode || "",
        userId: uid,
        userName: session.userName || "Admin",
      });
    }
  }

  // 3. Search in User collections (central + respected tenant DBs)
  const phoneMatches = last10.length === 10 ? await findUsersByPhoneAcrossDbs(last10) : [];
  const matchedUser = resolvedTenant
    ? phoneMatches.find(
        (u) => String(u.tenantId?._id || u.tenantId) === String(resolvedTenant._id),
      )
    : phoneMatches[0];

  if (matchedUser) {
    const tId =
      matchedUser.tenantId?._id ||
      matchedUser.tenantId ||
      matchedUser.primaryTenantId ||
      resolvedTenant?._id;
    const tDoc = tId ? await Tenant.findById(tId).lean() : null;

    return buildResult("ADMIN", {
      tenantId: tDoc?._id || tId,
      tenantName: tDoc?.businessName || matchedUser.tenantId?.businessName || "TrueBill",
      clientCode: tDoc?.clientCode || "",
      userId: matchedUser._id,
      userName: matchedUser.name || matchedUser.username || "Staff",
    });
  }

  // 4. Search in Tenant collection directly (Owner Phone -> ADMIN)
  if (!resolvedTenant) {
    const tenant = await Tenant.findOne({
      $or: [{ phone: { $in: formats } }, { contactPhone: { $in: formats } }],
      isActive: true,
      isDeleted: { $ne: true },
    }).lean();

    if (tenant) {
      const uid = await resolveAdminUserIdForTenant(tenant._id);
      return buildResult("ADMIN", {
        tenantId: tenant._id,
        tenantName: tenant.businessName,
        clientCode: tenant.clientCode || "",
        userId: uid,
        userName: tenant.contactPerson || tenant.businessName,
      });
    }
  } else if (
    formats.includes(String(resolvedTenant.phone || "").trim()) ||
    formats.includes(String(resolvedTenant.contactPhone || "").trim())
  ) {
    const uid = await resolveAdminUserIdForTenant(resolvedTenant._id);
    return buildResult("ADMIN", {
      tenantId: resolvedTenant._id,
      tenantName: resolvedTenant.businessName,
      clientCode: resolvedTenant.clientCode || "",
      userId: uid,
      userName: resolvedTenant.contactPerson || resolvedTenant.businessName,
    });
  }

  // 5. Search Customer & Supplier across per-tenant DBs
  const candidateTenants = resolvedTenant
    ? [resolvedTenant]
    : await Tenant.find({ isActive: true, isDeleted: { $ne: true } })
        .select("+externalMongoUriEncrypted")
        .sort({ updatedAt: -1 })
        .lean();

  const phoneRegex = last10.length === 10 ? new RegExp(`${last10}$`) : null;
  const partyPhoneOr = [
    { phone: { $in: formats } },
    { alternatePhone: { $in: formats } },
    ...(phoneRegex
      ? [{ phone: phoneRegex }, { alternatePhone: phoneRegex }]
      : []),
  ];

  for (const t of candidateTenants) {
    try {
      await ensureTenantConnection(t);
      const models = getTenantAccountingModels(getReadyTenantConnection(t));

      const customer = await models.Customer.findOne({
        tenantId: t._id,
        isDeleted: { $ne: true },
        $or: partyPhoneOr,
      }).lean();

      if (customer) {
        return buildResult("CUSTOMER", {
          tenantId: t._id,
          tenantName: t.businessName,
          clientCode: t.clientCode || "",
          customerId: customer._id,
          customerName: customer.customerName,
          customerCode: customer.customerCode,
          userName: customer.contactPerson || customer.customerName,
        });
      }

      const supplier = await models.Supplier.findOne({
        tenantId: t._id,
        isDeleted: { $ne: true },
        $or: partyPhoneOr,
      }).lean();

      if (supplier) {
        return buildResult("SUPPLIER", {
          tenantId: t._id,
          tenantName: t.businessName,
          clientCode: t.clientCode || "",
          supplierId: supplier._id,
          supplierName: supplier.supplierName,
          supplierCode: supplier.supplierCode,
          userName: supplier.contactPerson || supplier.supplierName,
        });
      }
    } catch {
      /* ignore temporarily unreachable external cluster during lookup */
    }
  }

  // 6. Unregistered caller (GUEST)
  return buildResult("GUEST", {
    tenantId: resolvedTenant?._id || null,
    tenantName: resolvedTenant?.businessName || "TrueBill",
    clientCode: resolvedTenant?.clientCode || "",
    userName: "Guest",
  });
}

/**
 * Switch active company for an authenticated WhatsApp Admin/Developer
 */
async function switchTenantForPhone(rawPhone, query, currentIdentity) {
  const phone = cleanPhone(rawPhone);
  if (!phone) return { success: false, message: "Phone number is required." };

  const cleanQuery = String(query || "").trim();
  const isDev = Boolean(
    currentIdentity?.userId &&
      (await User.exists({ _id: currentIdentity.userId, platformRole: "developer" }).catch(() => false)),
  );

  let tenants = [];
  if (isDev) {
    tenants = await Tenant.find({ isActive: true, isDeleted: { $ne: true } })
      .select("_id clientCode businessName")
      .lean();
  } else {
    tenants = await listAccessibleTenants(phone);
    if (currentIdentity?.tenantId && !tenants.some((t) => String(t._id) === String(currentIdentity.tenantId))) {
      const cur = await Tenant.findById(currentIdentity.tenantId).select("_id clientCode businessName").lean();
      if (cur) tenants.unshift(cur);
    }
  }

  if (!cleanQuery) {
    if (!tenants.length) {
      return { success: false, message: "No companies found for your account." };
    }
    const list = tenants
      .map(
        (t) =>
          `• *${t.clientCode}* — ${t.businessName}${
            String(t._id) === String(currentIdentity?.tenantId) ? " _(active)_" : ""
          }`,
      )
      .join("\n");
    return {
      success: true,
      message: `🏢 *Your Companies:*\n\n${list}\n\n_Reply *"switch TRD004"* to switch active company._`,
    };
  }

  const upper = cleanQuery.toUpperCase();
  const rx = new RegExp(cleanQuery.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  const target =
    tenants.find((t) => String(t.clientCode || "").toUpperCase() === upper) ||
    tenants.find((t) => rx.test(t.businessName || ""));

  if (!target) {
    const avail = tenants.map((t) => `${t.clientCode} (${t.businessName})`).join(", ");
    return {
      success: false,
      message: `❌ Company "${cleanQuery}" not found for your account.${avail ? `\nAvailable: ${avail}` : ""}`,
    };
  }

  const uid = await resolveAdminUserIdForTenant(target._id, currentIdentity?.userId);
  const expiresAt = new Date(Date.now() + SESSION_DURATION_HOURS * 60 * 60 * 1000);

  await WhatsAppSession.findOneAndUpdate(
    { phone },
    {
      phone,
      userId: uid || currentIdentity?.userId,
      userName: currentIdentity?.userName || "Admin",
      tenantId: target._id,
      tenantName: target.businessName,
      expiresAt,
    },
    { upsert: true, new: true },
  );

  return {
    success: true,
    tenant: target,
    message: `✅ Switched active company to *${target.businessName}* (*${target.clientCode}*).\nYou can now ask about sales, stock, invoices, or create orders for *${target.clientCode}*.`,
  };
}

/**
 * Manual login fallback if phone number is not yet in the DB (or to switch tenant)
 */
async function authenticate(rawPhone, identifier, password) {
  const phone = cleanPhone(rawPhone);
  if (!phone) {
    return { success: false, message: "Phone number is required." };
  }

  const inputId = String(identifier || "").trim();
  const inputPass = String(password || "").trim();

  if (!inputId || !inputPass) {
    return {
      success: false,
      message: "Please provide both username/email and password.\nFormat: `login: <username> <password>`",
    };
  }

  const { user, UserModel, tenant: resolvedUserTenant } = await findUserForLoginAcrossDbs(inputId);

  if (!user) {
    return {
      success: false,
      message: "❌ User not found with those details. Please check your username/email.",
    };
  }

  const isPasswordValid = await bcrypt.compare(inputPass, user.password);
  if (!isPasswordValid) {
    return {
      success: false,
      message: "❌ Incorrect password. Please try again.",
    };
  }

  let tenant = resolvedUserTenant;
  const tenantId = user.tenantId || user.primaryTenantId || tenant?._id;
  if (!tenant && tenantId) {
    tenant = await Tenant.findById(tenantId).lean();
  }
  if (!tenant) {
    return {
      success: false,
      message: "❌ No business/tenant linked to this account.",
    };
  }

  // Auto-save this phone to the user if blank so future messages stay linked
  if (!user.phone && phone.length >= 10) {
    await (UserModel || User).findByIdAndUpdate(user._id, { phone: phone.slice(-10) }).catch(() => {});
  }

  const expiresAt = new Date(Date.now() + SESSION_DURATION_HOURS * 60 * 60 * 1000);

  await WhatsAppSession.findOneAndUpdate(
    { phone },
    {
      phone,
      userId: user._id,
      userName: user.name || user.username || "User",
      tenantId: tenant._id,
      tenantName: tenant.businessName,
      expiresAt,
    },
    { upsert: true, new: true },
  );

  return {
    success: true,
    user: { name: user.name, tenantName: tenant.businessName, clientCode: tenant.clientCode },
    message: `✅ *Authentication Successful!*\n\nWelcome *${user.name}* (*${tenant.businessName}*${tenant.clientCode ? ` · ${tenant.clientCode}` : ""}).\n\nYour WhatsApp is connected. Try:\n• *"Today sales"* or *"Today cashflow"*\n• *"Create po for <supplier> item PR001"*\n• *"Low stock items"*`,
  };
}

async function logout(rawPhone) {
  const phone = cleanPhone(rawPhone);
  if (!phone) return "🔒 Signed out.";
  await WhatsAppSession.deleteOne({ phone });
  return "🔒 You have been logged out.";
}

module.exports = {
  identifyTenantByPhone,
  switchTenantForPhone,
  authenticate,
  logout,
  cleanPhone,
};
