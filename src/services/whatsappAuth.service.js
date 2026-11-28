const bcrypt = require("bcrypt");
const User = require("../models/User");
const Tenant = require("../models/Tenant");
const WhatsAppSession = require("../models/WhatsAppSession");
const Customer = require("../modules/customers/customer.model");
const Supplier = require("../modules/suppliers/supplier.model");
const MessagingSettings = require("../models/MessagingSettings");

const SESSION_DURATION_HOURS = 24 * 30; // 30 days for mobile-identified users

/**
 * Normalizes phone numbers to digits only
 */
function cleanPhone(rawPhone) {
  if (!rawPhone) return "";
  let digits = String(rawPhone).replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.length === 10) digits = "91" + digits;
  return digits;
}

/**
 * Automatically identifies Tenant, Role, and Identity directly from mobile number!
 * Roles: "ADMIN" | "CUSTOMER" | "SUPPLIER" | "GUEST"
 */
async function identifyTenantByPhone(rawPhone, businessPhoneId = null) {
  const digits = cleanPhone(rawPhone);
  if (!digits) return null;

  const last10 = digits.slice(-10);
  const possiblePhoneFormats = [
    digits,
    last10,
    `+91${last10}`,
    `91${last10}`,
    `+91 ${last10}`,
    `0${last10}`,
  ];

  let resolvedTenant = null;

  // 1. If businessPhoneId is provided from Meta Webhook, resolve target Tenant first
  if (businessPhoneId) {
    const settings = await MessagingSettings.findOne({
      "whatsapp.phoneNumberId": String(businessPhoneId).trim(),
    }).lean();

    if (settings?.tenantId) {
      resolvedTenant = await Tenant.findById(settings.tenantId).lean();
    }
  }

  // Helper to build standardized identity object
  const buildResult = (role, data) => ({
    authenticated: role !== "GUEST",
    role, // "ADMIN" | "CUSTOMER" | "SUPPLIER" | "GUEST"
    phone: digits,
    last10,
    tenantId: data.tenantId,
    tenantName: data.tenantName || "Business",
    userId: data.userId || null,
    userName: data.userName || "",
    customerId: data.customerId || null,
    customerName: data.customerName || "",
    customerCode: data.customerCode || "",
    supplierId: data.supplierId || null,
    supplierName: data.supplierName || "",
    supplierCode: data.supplierCode || "",
  });

  const tenantFilter = resolvedTenant ? { tenantId: resolvedTenant._id } : {};

  // 2. Search in User collection (ADMIN / STAFF)
  let user = await User.findOne({
    ...tenantFilter,
    phone: { $in: possiblePhoneFormats },
  }).lean();

  if (!user && last10.length === 10) {
    user = await User.findOne({
      ...tenantFilter,
      phone: new RegExp(`${last10}$`),
    }).lean();
  }

  if (user) {
    const tId = user.tenantId || user.primaryTenantId || resolvedTenant?._id;
    let tName = resolvedTenant?.businessName;
    if (!tName && tId) {
      const t = await Tenant.findById(tId).lean();
      if (t) tName = t.businessName;
    }

    return buildResult("ADMIN", {
      tenantId: tId,
      tenantName: tName || "TrueBill",
      userId: user._id,
      userName: user.name || user.username || "Staff",
    });
  }

  // 3. Search in Tenant collection directly (Owner Phone -> ADMIN)
  if (!resolvedTenant) {
    const tenant = await Tenant.findOne({
      $or: [
        { phone: { $in: possiblePhoneFormats } },
        { contactPhone: { $in: possiblePhoneFormats } },
      ],
      isActive: true,
    }).lean();

    if (tenant) {
      return buildResult("ADMIN", {
        tenantId: tenant._id,
        tenantName: tenant.businessName,
        userName: tenant.contactPerson || tenant.businessName,
      });
    }
  }

  // 4. Check active password session (ADMIN / STAFF)
  const session = await WhatsAppSession.findOne({
    phone: digits,
    expiresAt: { $gt: new Date() },
  }).lean();

  if (session) {
    return buildResult("ADMIN", {
      tenantId: session.tenantId,
      tenantName: session.tenantName,
      userId: session.userId,
      userName: session.userName,
    });
  }

  // 5. Check Customer collection (CUSTOMER)
  const customerQuery = {
    ...tenantFilter,
    $or: [
      { phone: { $in: possiblePhoneFormats } },
      { alternatePhone: { $in: possiblePhoneFormats } },
    ],
  };

  let customer = await Customer.findOne(customerQuery).lean();
  if (!customer && last10.length === 10) {
    customer = await Customer.findOne({
      ...tenantFilter,
      $or: [
        { phone: new RegExp(`${last10}$`) },
        { alternatePhone: new RegExp(`${last10}$`) },
      ],
    }).lean();
  }

  if (customer) {
    let tName = resolvedTenant?.businessName;
    if (!tName && customer.tenantId) {
      const t = await Tenant.findById(customer.tenantId).lean();
      if (t) tName = t.businessName;
    }

    return buildResult("CUSTOMER", {
      tenantId: customer.tenantId,
      tenantName: tName || "TrueBill",
      customerId: customer._id,
      customerName: customer.customerName,
      customerCode: customer.customerCode,
      userName: customer.contactPerson || customer.customerName,
    });
  }

  // 6. Check Supplier collection (SUPPLIER)
  const supplierQuery = {
    ...tenantFilter,
    $or: [
      { phone: { $in: possiblePhoneFormats } },
      { alternatePhone: { $in: possiblePhoneFormats } },
    ],
  };

  let supplier = await Supplier.findOne(supplierQuery).lean();
  if (!supplier && last10.length === 10) {
    supplier = await Supplier.findOne({
      ...tenantFilter,
      $or: [
        { phone: new RegExp(`${last10}$`) },
        { alternatePhone: new RegExp(`${last10}$`) },
      ],
    }).lean();
  }

  if (supplier) {
    let tName = resolvedTenant?.businessName;
    if (!tName && supplier.tenantId) {
      const t = await Tenant.findById(supplier.tenantId).lean();
      if (t) tName = t.businessName;
    }

    return buildResult("SUPPLIER", {
      tenantId: supplier.tenantId,
      tenantName: tName || "TrueBill",
      supplierId: supplier._id,
      supplierName: supplier.supplierName,
      supplierCode: supplier.supplierCode,
      userName: supplier.contactPerson || supplier.supplierName,
    });
  }

  // 7. Unregistered caller (GUEST)
  return buildResult("GUEST", {
    tenantId: resolvedTenant?._id || null,
    tenantName: resolvedTenant?.businessName || "TrueBill",
    userName: "Guest",
  });
}

/**
 * Manual login fallback if phone number is not yet in the DB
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

  const lower = inputId.toLowerCase();
  const queryConditions = [
    { email: lower },
    { username: lower },
    { clientCode: inputId.toUpperCase() },
  ];

  const digits = inputId.replace(/\D/g, "");
  if (digits.length >= 10) {
    queryConditions.push({ phone: digits.slice(-10) });
  }

  const user = await User.findOne({ $or: queryConditions }).select("+password");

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

  const tenantId = user.tenantId || user.primaryTenantId;
  if (!tenantId) {
    return {
      success: false,
      message: "❌ No business/tenant linked to this account.",
    };
  }

  const tenant = await Tenant.findById(tenantId).lean();
  const tenantName = tenant ? tenant.businessName : "Business";

  // Auto-save this phone to the user so future messages don't need login!
  if (!user.phone && phone.length >= 10) {
    await User.findByIdAndUpdate(user._id, { phone: phone.slice(-10) });
  }

  const expiresAt = new Date(Date.now() + SESSION_DURATION_HOURS * 60 * 60 * 1000);

  await WhatsAppSession.findOneAndUpdate(
    { phone },
    {
      phone,
      userId: user._id,
      userName: user.name || user.username || "User",
      tenantId: tenant._id,
      tenantName,
      expiresAt,
    },
    { upsert: true, new: true }
  );

  return {
    success: true,
    user: { name: user.name, tenantName },
    message: `✅ *Authentication Successful!*\n\nWelcome *${user.name}* (*${tenantName}*).\n\nYour mobile number is now connected. You can ask:\n• *"Today total cashflow"*\n• *"Today sales"*\n• Or any question directly!`,
  };
}

async function logout(rawPhone) {
  const phone = cleanPhone(rawPhone);
  if (!phone) return;
  await WhatsAppSession.deleteOne({ phone });
  return "🔒 You have been logged out.";
}

module.exports = {
  identifyTenantByPhone,
  authenticate,
  logout,
  cleanPhone,
};
