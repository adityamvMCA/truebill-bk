const mongoose = require("mongoose");
const bcrypt = require("bcrypt");

const Tenant = require("../models/Tenant");
const User = require("../models/User");

const { randomBytes } = require("node:crypto");

const {
  getTenantDatabaseName,
} = require("../tenancy/tenantDatabaseNames");

const {
  provisionTenantDatabase,
} = require("../tenancy/provisionTenantDatabase");
const {
  testExternalMongoConnection,
} = require("../tenancy/tenantConnectionManager");
const {
  syncTenantExternalClusterRegistry,
} = require("../tenancy/externalClusterSync");
const {
  getTenantUserModelForTenant,
  isEmailTakenAcrossSystem,
  findTenantUserRecord,
  getTenantUsersCombined,
  countTenantUsersCombined,
} = require("../tenancy/tenantUserResolver");
const {
  encryptTenantSecret,
  validateMongoConnectionUri,
  redactMongoHost,
  sanitizeTenant,
} = require("../utils/tenantSecretCrypto");
const { getNextSequence } = require("../utils/sequenceGenerator");

const {
  getRolePermissions,
  getEffectiveUserPermissions,
} = require("../utils/permissions");
const { MODULES } = require("../config/accessModel");
const { ROLE_PERMISSIONS } = require("../config/constants");

const { PLANS: SUBSCRIPTION_PLANS } = require("../config/subscriptionPlans");
const emailNotificationService = require("../services/email/emailNotificationService");

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const PHONE_REGEX = /^[6-9]\d{9}$/;

const PINCODE_REGEX = /^[1-9][0-9]{5}$/;

const GST_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

const PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]$/;

const ALLOWED_ROLES = [
  "admin",
  "manager",
  "accountant",
  "sales",
  "purchase",
  "inventory",
  "viewer",
];

const normalizeOptionalText = (value) => {
  if (value === undefined || value === null || String(value).trim() === "") {
    return undefined;
  }

  return String(value).trim();
};

const normalizePhone = (phone) => {
  const value = normalizeOptionalText(phone);

  if (!value) {
    return undefined;
  }

  return value.replace(/\D/g, "").slice(-10);
};

const getMapValue = (mapOrObject, key) => {
  if (!mapOrObject) {
    return undefined;
  }

  if (typeof mapOrObject.get === "function") {
    return mapOrObject.get(key);
  }

  if (typeof mapOrObject === "object") {
    return mapOrObject[key];
  }

  return undefined;
};

const validateTenantBusinessFields = ({
  email,
  phone,
  gstNo,
  panNo,
  pincode,
}) => {
  const normalizedEmail = normalizeOptionalText(email)?.toLowerCase();

  if (normalizedEmail && !EMAIL_REGEX.test(normalizedEmail)) {
    return {
      error: "Invalid business email",
    };
  }

  const normalizedPhone = normalizePhone(phone);

  if (normalizedPhone && !PHONE_REGEX.test(normalizedPhone)) {
    return {
      error: "Invalid phone number",
    };
  }

  const normalizedGst = normalizeOptionalText(gstNo)?.toUpperCase();

  if (normalizedGst && !GST_REGEX.test(normalizedGst)) {
    return {
      error: "Invalid GST number",
    };
  }

  const normalizedPan = normalizeOptionalText(panNo)?.toUpperCase();

  if (normalizedPan && !PAN_REGEX.test(normalizedPan)) {
    return {
      error: "Invalid PAN number",
    };
  }

  const normalizedPincode = normalizeOptionalText(pincode);

  if (normalizedPincode && !PINCODE_REGEX.test(normalizedPincode)) {
    return {
      error: "Invalid pincode",
    };
  }

  return {
    normalizedEmail,
    normalizedPhone,
    normalizedGst,
    normalizedPan,
    normalizedPincode,
  };
};

const validateTenantId = (tenantId) => {
  return mongoose.isValidObjectId(tenantId);
};

const validateUserId = (userId) => {
  return mongoose.isValidObjectId(userId);
};

const isTenantSubscriptionActive = (tenant) => {
  if (!tenant || tenant.isActive === false) {
    return false;
  }

  if (tenant.status !== "active") {
    return false;
  }

  if (
    tenant.subscriptionEnd &&
    new Date(tenant.subscriptionEnd) <= new Date()
  ) {
    return false;
  }

  return true;
};

const getTenantUserLimit = (tenant) => {
  const plan = SUBSCRIPTION_PLANS[tenant.subscriptionPlan];

  const customLimit = getMapValue(tenant.limits, "users");

  if (customLimit !== undefined && customLimit !== null) {
    return {
      limit: Number(customLimit),
      plan,
    };
  }

  return {
    limit: plan?.limits?.users,
    plan,
  };
};

const toPublicUser = (user) => ({
  _id: user._id,
  id: user._id,
  name: user.name,
  email: user.email,
  phone: user.phone,
  role: user.role,
  designation: user.designation,
  notes: user.notes,
  platformRole: user.platformRole,
  tenantId: user.tenantId,
  clientCode: user.clientCode,
  permissions: getEffectiveUserPermissions(user),
  hasCustomPermissions: Boolean(user.hasCustomPermissions),
  isActive: user.isActive !== false,
  createdAt: user.createdAt,
  updatedAt: user.updatedAt,
});

const getTenantRoleDefinitions = async (req, res) => {
  return res.json({
    success: true,
    roles: ALLOWED_ROLES,
    defaultPermissionsByRole: ROLE_PERMISSIONS,
    modules: MODULES,
  });
};

const getTenants = async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);

    const limit = Math.min(
      Math.max(parseInt(req.query.limit, 10) || 20, 1),
      100,
    );

    const skip = (page - 1) * limit;

    const filter = {
      isActive: true,
    };

    if (req.query.status) {
      filter.status = String(req.query.status).trim().toLowerCase();
    }

    if (req.query.search?.trim()) {
      const search = String(req.query.search).trim();

      filter.$or = [
        {
          businessName: {
            $regex: search,
            $options: "i",
          },
        },
        {
          clientCode: {
            $regex: search,
            $options: "i",
          },
        },
        {
          email: {
            $regex: search,
            $options: "i",
          },
        },
      ];
    }

    const [tenants, total] = await Promise.all([
      Tenant.find(filter)
        .sort({
          createdAt: -1,
        })
        .skip(skip)
        .limit(limit)
        .lean(),

      Tenant.countDocuments(filter),
    ]);

    const userCountEntries = await Promise.all(
      tenants.map(async (tenant) => [
        String(tenant._id),
        await countTenantUsersCombined(tenant, { isActive: true }).catch(() => 0),
      ]),
    );
    const userCountMap = new Map(userCountEntries);

    const result = tenants.map((tenant) => ({
      ...sanitizeTenant(tenant),
      userCount: userCountMap.get(String(tenant._id)) || 0,
    }));

    return res.json({
      success: true,
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
      tenants: result,
    });
  } catch (error) {
    console.error("Get tenants error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch tenants",
    });
  }
};

const getTenantById = async (req, res) => {
  try {
    const { tenantId } = req.params;

    if (!validateTenantId(tenantId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid tenant id",
      });
    }

    const tenant = await Tenant.findOne({
      _id: tenantId,
      isActive: true,
    }).lean();

    if (!tenant) {
      return res.status(404).json({
        success: false,
        message: "Tenant not found",
      });
    }

    const userCount = await countTenantUsersCombined(tenant, { isActive: true }).catch(() => 0);

    return res.json({
      success: true,
      tenant: {
        ...sanitizeTenant(tenant),
        userCount,
      },
    });
  } catch (error) {
    console.error("Get tenant error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch tenant",
    });
  }
};

// const createTenant = async (req, res) => {
//   const session =
//     await mongoose.startSession();

//   try {
//     const {
//       businessName,
//       businessType,
//       email,
//       phone,
//       gstNo,
//       panNo,
//       address,
//       city,
//       state,
//       pincode,
//       subscriptionPlan,
//       subscriptionEnd,
//       adminName,
//       adminEmail,
//       adminPassword,
//     } = req.body;

//     if (
//       !businessName?.trim() ||
//       !adminName?.trim() ||
//       !adminEmail?.trim() ||
//       !adminPassword
//     ) {
//       return res.status(400).json({
//         success: false,
//         message:
//           "businessName, adminName, adminEmail and adminPassword are required",
//       });
//     }

//     if (adminPassword.length < 6) {
//       return res.status(400).json({
//         success: false,
//         message:
//           "Admin password must be at least 6 characters",
//       });
//     }

//     const normalizedAdminEmail =
//       adminEmail.trim().toLowerCase();

//     if (
//       !EMAIL_REGEX.test(
//         normalizedAdminEmail,
//       )
//     ) {
//       return res.status(400).json({
//         success: false,
//         message: "Invalid admin email",
//       });
//     }

//     const businessValidation =
//       validateTenantBusinessFields({
//         email,
//         phone,
//         gstNo,
//         panNo,
//         pincode,
//       });

//     if (businessValidation.error) {
//       return res.status(400).json({
//         success: false,
//         message: businessValidation.error,
//       });
//     }

//     const planCode = String(
//       subscriptionPlan || "basic",
//     )
//       .trim()
//       .toLowerCase();

//     const selectedPlan =
//       SUBSCRIPTION_PLANS[planCode];

//     if (!selectedPlan) {
//       return res.status(400).json({
//         success: false,
//         message: "Invalid subscription plan",
//       });
//     }

//     const startDate = new Date();

//     const endDate = subscriptionEnd
//       ? new Date(
//           `${subscriptionEnd}T23:59:59.999`,
//         )
//       : new Date(
//           startDate.getTime() +
//             selectedPlan.durationDays *
//               24 *
//               60 *
//               60 *
//               1000,
//         );

//     if (
//       Number.isNaN(endDate.getTime()) ||
//       endDate <= startDate
//     ) {
//       return res.status(400).json({
//         success: false,
//         message:
//           "Subscription end date must be in the future",
//       });
//     }

//     const clientCode =
//       await getNextSequence(
//         "TRD",
//         "PLATFORM",
//       );

//     const hashedPassword =
//       await bcrypt.hash(
//         adminPassword,
//         12,
//       );

//     let createdTenant;
//     let createdAdmin;

//     await session.withTransaction(
//       async () => {
//         const tenantResult =
//           await Tenant.create(
//             [
//               {
//                 clientCode,
//                 businessName:
//                   businessName.trim(),
//                 businessType:
//                   businessType?.trim() ||
//                   "Trader",
//                 email:
//                   businessValidation.normalizedEmail,
//                 phone:
//                   businessValidation.normalizedPhone,
//                 gstNo:
//                   businessValidation.normalizedGst,
//                 panNo:
//                   businessValidation.normalizedPan,
//                 address:
//                   address?.trim() || undefined,
//                 city:
//                   city?.trim() || undefined,
//                 state:
//                   state?.trim() || undefined,
//                 pincode:
//                   businessValidation.normalizedPincode,
//                 subscriptionPlan: planCode,
//                 subscriptionStart: startDate,
//                 subscriptionEnd: endDate,
//                 features: [],
//                 status: "active",
//                 createdBy:
//                   req.user?.userId || null,
//               },
//             ],
//             {
//               session,
//             },
//           );

//         createdTenant = tenantResult[0];

//         const adminResult =
//           await User.create(
//             [
//               {
//                 name: adminName.trim(),
//                 email:
//                   normalizedAdminEmail,
//                 password: hashedPassword,
//                 platformRole: "tenant",
//                 role: "admin",
//                 tenantId:
//                   createdTenant._id,
//                 clientCode,
//                 permissions:
//                   getRolePermissions("admin"),
//                 isActive: true,
//               },
//             ],
//             {
//               session,
//             },
//           );

//         createdAdmin = adminResult[0];
//       },
//     );

//     return res.status(201).json({
//       success: true,
//       message:
//         "Trader created successfully",
//       tenant: createdTenant,
//       admin: toPublicUser(createdAdmin),
//     });
//   } catch (error) {
//     if (error.code === 11000) {
//       const duplicateField =
//         Object.keys(
//           error.keyPattern || {},
//         )[0];

//       const duplicateMessages = {
//         email: "Email already exists",
//         clientCode:
//           "Client code already exists",
//       };

//       return res.status(409).json({
//         success: false,
//         message:
//           duplicateMessages[
//             duplicateField
//           ] ||
//           "A duplicate record already exists",
//       });
//     }

//     console.error(
//       "Create tenant error:",
//       error,
//     );

//     return res.status(500).json({
//       success: false,
//       message: "Failed to create trader",
//     });
//   } finally {
//     await session.endSession();
//   }
// };

const testExternalDatabaseConnection = async (req, res) => {
  try {
    if (process.env.TENANT_DATABASES_ENABLED !== "true") {
      return res.status(503).json({
        success: false,
        message: "Dedicated tenant databases are not enabled",
      });
    }

    const { externalMongoUri, externalDatabaseName } = req.body || {};

    let validatedUri;
    try {
      validatedUri = validateMongoConnectionUri(externalMongoUri);
    } catch (validationError) {
      return res.status(400).json({
        success: false,
        message: validationError.message,
      });
    }

    const cleanDbName =
      typeof externalDatabaseName === "string" && externalDatabaseName.trim()
        ? externalDatabaseName.trim()
        : "";

    const result = await testExternalMongoConnection({
      uri: validatedUri,
      dbName: cleanDbName,
    });

    if (!result.isReplicaSet) {
      return res.status(400).json({
        success: false,
        message:
          "Connected, but MongoDB Replica Set was not detected. Multi-document accounting transactions require MongoDB Atlas or a Replica Set.",
        data: result,
      });
    }

    if (cleanDbName && result.existingCollectionCount > 0) {
      return res.status(400).json({
        success: false,
        message: `Target database "${cleanDbName}" already contains ${result.existingCollectionCount} collection(s). Leave Custom Database Name empty to auto-create a fresh isolated database.`,
        data: result,
      });
    }

    return res.json({
      success: true,
      message: `Connected to MongoDB Atlas cluster (${result.host})${result.replicaSet ? ` [${result.replicaSet}]` : ""}`,
      data: result,
    });
  } catch (error) {
    return res.status(400).json({
      success: false,
      message: `Could not connect to MongoDB Atlas: ${error?.message || "Connection failed"}`,
    });
  }
};

const createTenant = async (req, res) => {
  let createdTenantId = null;
  let createdAdminId = null;

  try {
    if (process.env.TENANT_DATABASES_ENABLED !== "true") {
      return res.status(503).json({
        success: false,
        message:
          "Dedicated tenant databases are not enabled",
      });
    }

    const {
      businessName,
      businessType,
      email,
      phone,
      gstNo,
      panNo,
      address,
      city,
      state,
      pincode,
      subscriptionPlan,
      subscriptionEnd,
      adminName,
      adminEmail,
      adminPassword,
      databaseTarget,
      externalMongoUri,
      externalDatabaseName,
    } = req.body || {};

    const resolvedDatabaseTarget = String(databaseTarget || "PRIMARY")
      .trim()
      .toUpperCase();

    if (!["PRIMARY", "EXTERNAL_ATLAS"].includes(resolvedDatabaseTarget)) {
      return res.status(400).json({
        success: false,
        message: "databaseTarget must be PRIMARY or EXTERNAL_ATLAS",
      });
    }

    const cleanExternalDbName =
      resolvedDatabaseTarget === "EXTERNAL_ATLAS" &&
      typeof externalDatabaseName === "string" &&
      externalDatabaseName.trim()
        ? externalDatabaseName.trim()
        : "";

    if (["admin", "config", "local"].includes(cleanExternalDbName.toLowerCase())) {
      return res.status(400).json({
        success: false,
        message: "External database name cannot be admin, config, or local",
      });
    }

    if (
      typeof businessName !== "string" ||
      !businessName.trim() ||
      typeof adminName !== "string" ||
      !adminName.trim() ||
      typeof adminEmail !== "string" ||
      !adminEmail.trim() ||
      typeof adminPassword !== "string" ||
      !adminPassword
    ) {
      return res.status(400).json({
        success: false,
        message:
          "businessName, adminName, adminEmail and adminPassword are required",
      });
    }

    if (adminPassword.length < 6) {
      return res.status(400).json({
        success: false,
        message:
          "Admin password must be at least 6 characters",
      });
    }

    if (Buffer.byteLength(adminPassword, "utf8") > 72) {
      return res.status(400).json({
        success: false,
        message:
          "Admin password must not exceed 72 UTF-8 bytes",
      });
    }

    const normalizedAdminEmail = adminEmail
      .trim()
      .toLowerCase();

    if (!EMAIL_REGEX.test(normalizedAdminEmail)) {
      return res.status(400).json({
        success: false,
        message: "Invalid admin email",
      });
    }

    const businessValidation =
      validateTenantBusinessFields({
        email,
        phone,
        gstNo,
        panNo,
        pincode,
      });

    if (businessValidation.error) {
      return res.status(400).json({
        success: false,
        message: businessValidation.error,
      });
    }

    const planCode = String(
      subscriptionPlan || "basic",
    )
      .trim()
      .toLowerCase();

    const selectedPlan = Object.prototype.hasOwnProperty.call(
      SUBSCRIPTION_PLANS,
      planCode,
    )
      ? SUBSCRIPTION_PLANS[planCode]
      : null;

    if (!selectedPlan) {
      return res.status(400).json({
        success: false,
        message: "Invalid subscription plan",
      });
    }

    const startDate = new Date();

    let endDate;

    if (subscriptionEnd) {
      if (
        typeof subscriptionEnd !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(subscriptionEnd)
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Subscription end date must use YYYY-MM-DD",
        });
      }

      const calendarDate = new Date(
        `${subscriptionEnd}T00:00:00.000Z`,
      );

      if (
        Number.isNaN(calendarDate.getTime()) ||
        calendarDate.toISOString().slice(0, 10) !==
          subscriptionEnd
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid subscription end date",
        });
      }

      endDate = new Date(
        `${subscriptionEnd}T23:59:59.999+05:30`,
      );
    } else {
      const durationDays = Number(
        selectedPlan.durationDays,
      );

      if (
        !Number.isFinite(durationDays) ||
        durationDays <= 0
      ) {
        throw new Error(
          "Subscription plan has an invalid duration",
        );
      }

      endDate = new Date(
        startDate.getTime() +
          durationDays * 24 * 60 * 60 * 1000,
      );
    }

    if (
      Number.isNaN(endDate.getTime()) ||
      endDate <= startDate
    ) {
      return res.status(400).json({
        success: false,
        message:
          "Subscription end date must be in the future",
      });
    }

    const existingAdmin = await isEmailTakenAcrossSystem(normalizedAdminEmail);

    if (existingAdmin) {
      return res.status(409).json({
        success: false,
        message: "Admin email already exists",
      });
    }

    if (businessValidation.normalizedEmail) {
      const existingBusiness = await Tenant.exists({
        email: businessValidation.normalizedEmail,
      });

      if (existingBusiness) {
        return res.status(409).json({
          success: false,
          message: "Business email already exists",
        });
      }
    }

    let externalMongoUriEncrypted = "";
    let externalMongoHost = "";

    if (resolvedDatabaseTarget === "EXTERNAL_ATLAS") {
      let validatedUri;
      try {
        validatedUri = validateMongoConnectionUri(externalMongoUri);
      } catch (uriErr) {
        return res.status(400).json({
          success: false,
          message: uriErr.message,
        });
      }

      let testResult;
      try {
        testResult = await testExternalMongoConnection({
          uri: validatedUri,
          dbName: cleanExternalDbName,
        });
      } catch (connErr) {
        return res.status(400).json({
          success: false,
          message: `Could not connect to External MongoDB Atlas: ${connErr?.message || "Connection failed"}`,
        });
      }

      if (!testResult.isReplicaSet) {
        return res.status(400).json({
          success: false,
          message:
            "External MongoDB server must be a Replica Set (MongoDB Atlas) for accounting transactions.",
        });
      }

      if (cleanExternalDbName && testResult.existingCollectionCount > 0) {
        return res.status(400).json({
          success: false,
          message: `Target database "${cleanExternalDbName}" is not empty on the external cluster. Choose an empty DB name or leave it blank.`,
        });
      }

      externalMongoUriEncrypted = encryptTenantSecret(validatedUri);
      externalMongoHost = testResult.host || redactMongoHost(validatedUri);
    }

    const clientCode = await getNextSequence(
      "TRD",
      "PLATFORM",
    );

   const databaseKey = clientCode.trim().toLowerCase();

    const databaseName =
      getTenantDatabaseName(databaseKey);

    const hashedPassword = await bcrypt.hash(
      adminPassword,
      12,
    );

    const tenantId = new mongoose.Types.ObjectId();
    const adminId = new mongoose.Types.ObjectId();

    const createdBy = req.user?.userId || null;

    const mainSession =
      await mongoose.connection.startSession();

    try {
      await mainSession.withTransaction(async () => {
        await Tenant.create(
          [
            {
              _id: tenantId,
              clientCode,
              businessName: businessName.trim(),
              businessType:
                normalizeOptionalText(businessType) ||
                "Trader",
              email:
                businessValidation.normalizedEmail,
              phone:
                businessValidation.normalizedPhone,
              gstNo:
                businessValidation.normalizedGst,
              panNo:
                businessValidation.normalizedPan,
              address: normalizeOptionalText(address),
              city: normalizeOptionalText(city),
              state: normalizeOptionalText(state),
              pincode:
                businessValidation.normalizedPincode,
              subscriptionPlan: planCode,
              subscriptionStart: startDate,
              subscriptionEnd: endDate,
              features: [],
              status: "active",
              isActive: true,
              createdBy,

              databaseKey,
              databaseName,
              storageMode: "DEDICATED",
              databaseTarget: resolvedDatabaseTarget,
              externalMongoUriEncrypted,
              externalMongoHost,
              externalDatabaseName: cleanExternalDbName,
              provisioningStatus: "PROVISIONING",
              databaseSchemaVersion: 0,
              provisionedAt: null,
            },
          ],
          {
            session: mainSession,
            ordered: true,
          },
        );
      });
    } finally {
      await mainSession.endSession();
    }

    createdTenantId = tenantId;
    createdAdminId = adminId;

    const provisioningTenant =
      await Tenant.findById(tenantId).select("+externalMongoUriEncrypted");

    if (!provisioningTenant) {
      throw new Error(
        "Tenant was not found after registration",
      );
    }

    const provisioned = await provisionTenantDatabase({
      tenant: provisioningTenant,
      userId: createdBy,
    });

    // Create the tenant's admin user ONLY inside the tenant's respected database (`trustiq_tenant_<key>.users`)
    const TenantUser = await getTenantUserModelForTenant(provisioningTenant);
    if (!TenantUser) {
      throw new Error("Could not resolve tenant database user collection");
    }

    const createdTenantAdmin = await TenantUser.create({
      _id: adminId,
      name: adminName.trim(),
      email: normalizedAdminEmail,
      password: hashedPassword,
      platformRole: "tenant",
      role: "admin",
      tenantId,
      primaryTenantId: tenantId,
      clientCode,
      tenants: [
        {
          tenantId,
          role: "admin",
          isDefault: true,
          joinedAt: new Date(),
        },
      ],
      permissions: getRolePermissions("admin"),
      isActive: true,
    });

    let readyTenant;
    let activeAdmin = toPublicUser(createdTenantAdmin);

    const activationSession =
      await mongoose.connection.startSession();

    try {
      await activationSession.withTransaction(async () => {
        const tenant = await Tenant.findOne({
          _id: tenantId,
          storageMode: "DEDICATED",
          provisioningStatus: "PROVISIONING",
          isActive: true,
        }).session(activationSession);

        if (!tenant) {
          throw new Error(
            "Tenant provisioning state changed before activation",
          );
        }

        tenant.databaseSchemaVersion =
          provisioned.databaseSchemaVersion;

        tenant.provisionedAt = new Date();
        tenant.provisioningStatus = "READY";

        await tenant.save({
          session: activationSession,
        });

        readyTenant = sanitizeTenant(tenant);
      });
    } finally {
      await activationSession.endSession();
    }

    if (readyTenant.databaseTarget === "EXTERNAL_ATLAS") {
      try {
        await syncTenantExternalClusterRegistry(readyTenant._id);
      } catch (syncErr) {
        console.warn(
          `[ExternalClusterSync] Registry mirror warning for ${readyTenant.clientCode}:`,
          syncErr?.message || syncErr,
        );
      }
    }

    // Automatically dispatch welcome email & trial notification (non-blocking)
    try {
      const appBaseUrl = (
        process.env.FRONTEND_URL ||
        process.env.APP_URL ||
        "https://truebill.trustiqtech.com"
      ).replace(/\/$/, "");
      const loginUrl = `${appBaseUrl}/login`;
      emailNotificationService
        .sendWelcomeEmail(activeAdmin.email, {
          userName: activeAdmin.name,
          companyName: readyTenant.businessName || "Your Organization",
          email: activeAdmin.email,
          loginUrl,
        })
        .catch((err) =>
          console.error("[Email] Failed to dispatch welcome email to tenant admin:", err.message),
        );

      if (
        readyTenant.status === "trial" ||
        String(readyTenant.subscriptionPlan || "").toLowerCase().includes("trial")
      ) {
        const trialDays = readyTenant.subscriptionEnd
          ? Math.max(
              1,
              Math.ceil(
                (new Date(readyTenant.subscriptionEnd) - Date.now()) /
                  (1000 * 60 * 60 * 24),
              ),
            )
          : 14;

        emailNotificationService
          .sendFreeTrialStarted(activeAdmin.email, {
            userName: activeAdmin.name,
            companyName: readyTenant.businessName,
            planName: readyTenant.subscriptionPlan || "Standard Free Trial",
            trialDays,
            expiresOn: readyTenant.subscriptionEnd
              ? new Date(readyTenant.subscriptionEnd).toLocaleDateString("en-IN", {
                  day: "2-digit",
                  month: "short",
                  year: "numeric",
                })
              : "14 days from registration",
            loginUrl,
          })
          .catch((err) =>
            console.error("[Email] Failed to dispatch trial started email:", err.message),
          );
      }
    } catch (mailErr) {
      console.error("[Email] Non-blocking error triggering tenant welcome emails:", mailErr.message);
    }

    return res.status(201).json({
      success: true,
      message:
        "Trader created and tenant database provisioned successfully",
      tenant: readyTenant,
      admin: activeAdmin,
    });
  } catch (error) {
    console.error(
      "Create tenant error:",
      error,
    );

    if (createdTenantId) {
      try {
        // Do not demote a Tenant whose activation committed.
        await Tenant.updateOne(
          {
            _id: createdTenantId,
            storageMode: "DEDICATED",
            provisioningStatus: "PROVISIONING",
          },
          {
            $set: {
              provisioningStatus: "FAILED",
            },
          },
          {
            runValidators: true,
          },
        );
      } catch (statusError) {
        console.error(
          "Could not record provisioning failure:",
          statusError.message,
        );
      }

      return res.status(503).json({
        success: false,
        code: "TENANT_PROVISIONING_INCOMPLETE",
        message:
          "Tenant registration was saved, but provisioning or activation could not be confirmed. Check this tenant before retrying; do not create a duplicate.",
        tenantId: String(createdTenantId),
        adminId: createdAdminId
          ? String(createdAdminId)
          : null,
      });
    }

    if (error?.code === 11000) {
      const duplicateField =
        Object.keys(error.keyPattern || {})[0];

      const duplicateMessages = {
        email: "Email already exists",
        clientCode: "Client code already exists",
        databaseKey:
          "Database key already exists",
        databaseName:
          "Database name already exists",
      };

      return res.status(409).json({
        success: false,
        message:
          duplicateMessages[duplicateField] ||
          "A duplicate record already exists",
      });
    }

    return res.status(500).json({
      success: false,
      message: "Failed to create trader",
    });
  }
};
const updateTenant = async (req, res) => {
  try {
    const { tenantId } = req.params;

    if (!validateTenantId(tenantId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid tenant id",
      });
    }

    const tenant = await Tenant.findOne({
      _id: tenantId,
      isActive: true,
    });

    if (!tenant) {
      return res.status(404).json({
        success: false,
        message: "Tenant not found",
      });
    }

    const {
      businessName,
      businessType,
      email,
      phone,
      gstNo,
      panNo,
      address,
      city,
      state,
      pincode,
      logo,
      tagline,
      upi,
      bank,
      defaultCurrency,
      loyaltySettings,
      razorpaySettings,
      pageShortcuts,
    } = req.body;

    if (businessName !== undefined && !String(businessName).trim()) {
      return res.status(400).json({
        success: false,
        message: "Business name cannot be empty",
      });
    }

    const businessValidation = validateTenantBusinessFields({
      email,
      phone,
      gstNo,
      panNo,
      pincode,
    });

    if (businessValidation.error) {
      return res.status(400).json({
        success: false,
        message: businessValidation.error,
      });
    }

    if (businessName !== undefined) {
      tenant.businessName = String(businessName).trim();
    }

    if (businessType !== undefined) {
      tenant.businessType = String(businessType).trim() || "Trader";
    }

    if (email !== undefined) {
      tenant.email = businessValidation.normalizedEmail || undefined;
    }

    if (phone !== undefined) {
      tenant.phone = businessValidation.normalizedPhone || undefined;
    }

    if (gstNo !== undefined) {
      tenant.gstNo = businessValidation.normalizedGst || undefined;
    }

    if (panNo !== undefined) {
      tenant.panNo = businessValidation.normalizedPan || undefined;
    }

    if (address !== undefined) {
      tenant.address = normalizeOptionalText(address);
    }

    if (city !== undefined) {
      tenant.city = normalizeOptionalText(city);
    }

    if (state !== undefined) {
      tenant.state = normalizeOptionalText(state);
    }

    if (pincode !== undefined) {
      tenant.pincode = businessValidation.normalizedPincode || undefined;
    }

    if (logo !== undefined) {
      tenant.logo = String(logo || "").trim();
    }

    if (tagline !== undefined) {
      tenant.tagline = String(tagline || "").trim();
    }

    if (upi !== undefined) {
      tenant.upi = String(upi || "").trim();
    }

    if (bank !== undefined && typeof bank === "object" && bank !== null) {
      tenant.bank = {
        name: String(bank.name || bank.bankName || "").trim(),
        accountNo: String(bank.accountNo || bank.accountNumber || "").trim(),
        ifsc: String(bank.ifsc || bank.ifscCode || "").trim().toUpperCase(),
        branch: String(bank.branch || "").trim(),
      };
    }

    if (defaultCurrency !== undefined) {
      const cur = String(defaultCurrency).trim().toUpperCase();
      if (["INR", "USD", "EUR", "GBP", "AED", "SGD", "AUD", "CAD", "JPY"].includes(cur)) {
        tenant.defaultCurrency = cur;
      }
    }

    if (loyaltySettings !== undefined && typeof loyaltySettings === "object" && loyaltySettings !== null) {
      tenant.loyaltySettings = {
        enabled: Boolean(loyaltySettings.enabled),
        pointsPer100Rupees: Math.min(100, Math.max(0, Number(loyaltySettings.pointsPer100Rupees ?? 1) || 0)),
        rupeesPerPoint: Math.min(100, Math.max(0.01, Number(loyaltySettings.rupeesPerPoint ?? 1) || 1)),
        minRedeemPoints: Math.max(0, Math.floor(Number(loyaltySettings.minRedeemPoints ?? 10) || 0)),
        maxRedeemPercent: Math.min(100, Math.max(1, Number(loyaltySettings.maxRedeemPercent ?? 25) || 25)),
      };
    }

    if (razorpaySettings !== undefined && typeof razorpaySettings === "object" && razorpaySettings !== null) {
      tenant.razorpaySettings = {
        enabled: Boolean(razorpaySettings.enabled),
      };
    }

    if (pageShortcuts !== undefined) {
      if (!Array.isArray(pageShortcuts)) {
        return res.status(400).json({
          success: false,
          message: "pageShortcuts must be an array",
        });
      }

      const seenKeys = new Set();
      const seenRoutes = new Set();
      const cleaned = [];

      for (const entry of pageShortcuts.slice(0, 40)) {
        const route = String(entry?.route || "").trim();
        const shortcut = String(entry?.shortcut || "").trim();
        const label = String(entry?.label || "").trim().slice(0, 80);
        if (!route || !shortcut) continue;
        if (!route.startsWith("/") || route.length > 140) {
          return res.status(400).json({
            success: false,
            message: `Invalid shortcut route: ${route}`,
          });
        }
        if (shortcut.length > 40) {
          return res.status(400).json({
            success: false,
            message: `Shortcut too long: ${shortcut}`,
          });
        }
        const keyNorm = shortcut.toUpperCase();
        if (seenKeys.has(keyNorm)) {
          return res.status(400).json({
            success: false,
            message: `Duplicate shortcut key: ${shortcut}`,
          });
        }
        if (seenRoutes.has(route)) continue;
        seenKeys.add(keyNorm);
        seenRoutes.add(route);
        cleaned.push({ route, shortcut, label });
      }

      tenant.pageShortcuts = cleaned;
    }

    await tenant.save();

    if (tenant.databaseTarget === "EXTERNAL_ATLAS") {
      syncTenantExternalClusterRegistry(tenant._id).catch((syncErr) =>
        console.warn("[ExternalClusterSync] Update tenant sync warning:", syncErr?.message || syncErr),
      );
    }

    return res.json({
      success: true,
      message: "Company settings updated successfully",
      tenant: sanitizeTenant(tenant),
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({
        success: false,
        message: "Business email already exists",
      });
    }

    console.error("Update tenant error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to update company settings",
    });
  }
};

const getTenantUsers = async (req, res) => {
  try {
    const { tenantId } = req.params;

    if (!validateTenantId(tenantId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid tenant id",
      });
    }

    const tenant = await Tenant.findOne({
      _id: tenantId,
      isActive: true,
    })
      .select("+externalMongoUriEncrypted")
      .lean();

    if (!tenant) {
      return res.status(404).json({
        success: false,
        message: "Tenant not found",
      });
    }

    const users = await getTenantUsersCombined(tenant);

    return res.json({
      success: true,
      users,
    });
  } catch (error) {
    console.error("Get tenant users error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch users",
    });
  }
};

const createTenantUser = async (req, res) => {
  try {
    const { tenantId } = req.params;

    const {
      name,
      email,
      phone,
      password,
      role,
      designation,
      notes,
      permissions,
      hasCustomPermissions,
    } = req.body;

    if (!validateTenantId(tenantId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid tenant id",
      });
    }

    if (!name?.trim() || !email?.trim() || !password) {
      return res.status(400).json({
        success: false,
        message: "Name, email and password are required",
      });
    }

    if (password.length < 6) {
      return res.status(400).json({
        success: false,
        message: "Password must be at least 6 characters",
      });
    }

    const normalizedEmail = email.trim().toLowerCase();

    const normalizedPhone = normalizePhone(phone);

    const normalizedRole = String(role || "viewer")
      .trim()
      .toLowerCase();

    if (!EMAIL_REGEX.test(normalizedEmail)) {
      return res.status(400).json({
        success: false,
        message: "Invalid email",
      });
    }

    if (normalizedPhone && !PHONE_REGEX.test(normalizedPhone)) {
      return res.status(400).json({
        success: false,
        message: "Invalid phone number",
      });
    }

    if (!ALLOWED_ROLES.includes(normalizedRole)) {
      return res.status(400).json({
        success: false,
        message: "Invalid role",
      });
    }

    const tenant = await Tenant.findOne({
      _id: tenantId,
      isActive: true,
    }).select("+externalMongoUriEncrypted");

    if (!tenant) {
      return res.status(404).json({
        success: false,
        message: "Tenant not found",
      });
    }

    if (!isTenantSubscriptionActive(tenant)) {
      return res.status(403).json({
        success: false,
        message: "Tenant subscription is not active",
      });
    }

    if (await isEmailTakenAcrossSystem(normalizedEmail)) {
      return res.status(409).json({
        success: false,
        message: "Email already exists",
      });
    }

    const activeUserCount = await countTenantUsersCombined(tenant, {
      isActive: true,
    });

    const { limit: effectiveUserLimit, plan } = getTenantUserLimit(tenant);

    if (
      Number.isFinite(effectiveUserLimit) &&
      activeUserCount >= effectiveUserLimit
    ) {
      return res.status(402).json({
        success: false,
        code: "USER_LIMIT_REACHED",
        message: "Your subscription user limit has been reached",
        limit: effectiveUserLimit,
        used: activeUserCount,
        includedUsers: plan?.includedUsers,
        extraUserPrice: plan?.extraUserPrice,
      });
    }

    // Create user inside the tenant's own respected database when DEDICATED
    const TenantUser = await getTenantUserModelForTenant(tenant);
    const TargetUserModel = TenantUser || User;

    const resolvedPermissions =
      normalizedRole === "admin"
        ? getRolePermissions("admin")
        : Array.isArray(permissions)
          ? [...new Set(permissions.map((p) => String(p || "").trim()).filter(Boolean))]
          : getRolePermissions(normalizedRole);

    const isCustomPerm =
      normalizedRole !== "admin" &&
      (hasCustomPermissions === true || Array.isArray(permissions));

    const user = await TargetUserModel.create({
      name: name.trim(),
      email: normalizedEmail,
      phone: normalizedPhone || undefined,
      password: await bcrypt.hash(password, 12),
      platformRole: "tenant",
      role: normalizedRole,
      designation: normalizeOptionalText(designation),
      notes: normalizeOptionalText(notes),
      tenantId: tenant._id,
      clientCode: tenant.clientCode,
      permissions: resolvedPermissions,
      hasCustomPermissions: isCustomPerm,
      isActive: true,
    });

    const publicUser = toPublicUser(user);

    // Automatically dispatch welcome email to newly created tenant user (non-blocking)
    try {
      const appBaseUrl = (
        process.env.FRONTEND_URL ||
        process.env.APP_URL ||
        "https://truebill.trustiqtech.com"
      ).replace(/\/$/, "");
      const loginUrl = `${appBaseUrl}/login`;
      emailNotificationService
        .sendWelcomeEmail(publicUser.email, {
          userName: publicUser.name,
          companyName: tenant.businessName || "Your Organization",
          email: publicUser.email,
          loginUrl,
        })
        .catch((err) =>
          console.error("[Email] Failed to dispatch welcome email to tenant user:", err.message),
        );
    } catch (mailErr) {
      console.error("[Email] Non-blocking error triggering tenant user welcome email:", mailErr.message);
    }

    return res.status(201).json({
      success: true,
      message: "User created successfully",
      user: publicUser,
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({
        success: false,
        message: "Email already exists",
      });
    }

    console.error("Create tenant user error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to create user",
    });
  }
};

const updateTenantUser = async (req, res) => {
  try {
    const { tenantId, userId } = req.params;

    const {
      name,
      email,
      phone,
      role,
      designation,
      notes,
      password,
      permissions,
      hasCustomPermissions,
    } = req.body;

    if (!validateTenantId(tenantId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid tenant id",
      });
    }

    if (!validateUserId(userId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid user id",
      });
    }

    const tenant = await Tenant.findOne({ _id: tenantId, isActive: true }).select(
      "+externalMongoUriEncrypted",
    );
    if (!tenant) {
      return res.status(404).json({
        success: false,
        message: "Tenant not found",
      });
    }

    const userRecord = await findTenantUserRecord(tenant, userId);

    if (!userRecord?.user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }
    const { user, inTenantDb } = userRecord;

    if (name !== undefined && !String(name).trim()) {
      return res.status(400).json({
        success: false,
        message: "Name cannot be empty",
      });
    }

    if (email !== undefined) {
      const normalizedEmail = String(email).trim().toLowerCase();

      if (!EMAIL_REGEX.test(normalizedEmail)) {
        return res.status(400).json({
          success: false,
          message: "Invalid email",
        });
      }

      if (normalizedEmail !== user.email && (await isEmailTakenAcrossSystem(normalizedEmail, user._id))) {
        return res.status(409).json({
          success: false,
          message: "Email already exists",
        });
      }

      user.email = normalizedEmail;
    }

    if (name !== undefined) {
      user.name = String(name).trim();
    }

    if (phone !== undefined) {
      const normalizedPhone = normalizePhone(phone);

      if (normalizedPhone && !PHONE_REGEX.test(normalizedPhone)) {
        return res.status(400).json({
          success: false,
          message: "Invalid phone number",
        });
      }

      user.phone = normalizedPhone || undefined;
    }

    if (role !== undefined) {
      const normalizedRole = String(role).trim().toLowerCase();

      if (!ALLOWED_ROLES.includes(normalizedRole)) {
        return res.status(400).json({
          success: false,
          message: "Invalid role",
        });
      }

      user.role = normalizedRole;

      if (normalizedRole === "admin") {
        user.permissions = getRolePermissions("admin");
        user.hasCustomPermissions = false;
      } else if (!Array.isArray(permissions)) {
        user.permissions = getRolePermissions(normalizedRole);
        user.hasCustomPermissions = false;
      }
    }

    if (designation !== undefined) {
      user.designation = normalizeOptionalText(designation);
    }

    if (notes !== undefined) {
      user.notes = normalizeOptionalText(notes);
    }

    if (String(user.role || "").toLowerCase() === "admin") {
      user.permissions = getRolePermissions("admin");
      user.hasCustomPermissions = false;
    } else if (Array.isArray(permissions)) {
      user.permissions = [
        ...new Set(permissions.map((p) => String(p || "").trim()).filter(Boolean)),
      ];
      user.hasCustomPermissions =
        hasCustomPermissions !== undefined ? Boolean(hasCustomPermissions) : true;
    } else if (hasCustomPermissions === false) {
      user.permissions = getRolePermissions(user.role);
      user.hasCustomPermissions = false;
    }

    if (password) {
      if (password.length < 6) {
        return res.status(400).json({
          success: false,
          message: "Password must be at least 6 characters",
        });
      }

      user.password = await bcrypt.hash(password, 12);
    }

    await user.save();

    if (!inTenantDb && tenant.databaseTarget === "EXTERNAL_ATLAS") {
      syncTenantExternalClusterRegistry(tenantId).catch((syncErr) =>
        console.warn("[ExternalClusterSync] Update user sync warning:", syncErr?.message || syncErr),
      );
    }

    return res.json({
      success: true,
      message: "User updated successfully",
      user: toPublicUser(user),
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({
        success: false,
        message: "Email already exists",
      });
    }

    console.error("Update tenant user error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to update user",
    });
  }
};

const updateTenantUserStatus = async (req, res) => {
  try {
    const { tenantId, userId } = req.params;

    const { isActive } = req.body;

    if (!validateTenantId(tenantId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid tenant id",
      });
    }

    if (!validateUserId(userId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid user id",
      });
    }

    if (typeof isActive !== "boolean") {
      return res.status(400).json({
        success: false,
        message: "isActive must be true or false",
      });
    }

    const tenant = await Tenant.findOne({ _id: tenantId, isActive: true }).select(
      "+externalMongoUriEncrypted",
    );
    if (!tenant) {
      return res.status(404).json({
        success: false,
        message: "Tenant not found",
      });
    }

    const userRecord = await findTenantUserRecord(tenant, userId);

    if (!userRecord?.user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }
    const { user, inTenantDb } = userRecord;

    if (user.role === "admin" && isActive === false) {
      const otherActiveAdmins = await countTenantUsersCombined(tenant, {
        role: "admin",
        isActive: true,
        excludeUserId: user._id,
      });

      if (otherActiveAdmins === 0) {
        return res.status(400).json({
          success: false,
          message: "At least one active admin is required",
        });
      }
    }

    user.isActive = isActive;

    await user.save();

    if (!inTenantDb && tenant.databaseTarget === "EXTERNAL_ATLAS") {
      syncTenantExternalClusterRegistry(tenantId).catch((syncErr) =>
        console.warn("[ExternalClusterSync] User status sync warning:", syncErr?.message || syncErr),
      );
    }

    return res.json({
      success: true,
      message: isActive
        ? "User activated successfully"
        : "User deactivated successfully",
      user: toPublicUser(user),
    });
  } catch (error) {
    console.error("Update tenant user status error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to update user status",
    });
  }
};

const syncExternalRegistry = async (req, res) => {
  try {
    const { tenantId } = req.params;

    if (!validateTenantId(tenantId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid tenant id",
      });
    }

    const result = await syncTenantExternalClusterRegistry(tenantId);
    if (result?.skipped) {
      return res.status(400).json({
        success: false,
        message: result.reason || "External sync skipped",
        data: result,
      });
    }

    return res.json({
      success: true,
      message: `Synced ${result.menusCount} menus and ${result.usersCount} users (dev + admin/staff) to ${result.databaseName} on external Atlas cluster`,
      data: result,
    });
  } catch (error) {
    console.error("Sync external registry error:", error);
    return res.status(500).json({
      success: false,
      message: error?.message || "Failed to sync external cluster registry",
    });
  }
};

module.exports = {
  getTenants,
  getTenantById,
  testExternalDatabaseConnection,
  syncExternalRegistry,
  createTenant,
  updateTenant,
  getTenantUsers,
  getTenantRoleDefinitions,
  createTenantUser,
  updateTenantUser,
  updateTenantUserStatus,
};
