const mongoose = require("mongoose");
const Tenant = require("../models/Tenant");
const { ensureTenantConnection } = require("../tenancy/tenantConnectionManager");
const { findUserByIdAcrossDbs } = require("../tenancy/tenantUserResolver");

const resolveTenant = async (req, res, next) => {
  try {
    const isPlatform =
      req.user.platformRole === "developer" ||
      req.user.platformRole === "support";

    const headerTenantId =
      req.headers["x-tenant-id"] || req.headers["x-selected-tenant-id"];

    let tenant = null;

    if (isPlatform) {
      const tenantId = headerTenantId;
      if (!tenantId || !mongoose.isValidObjectId(tenantId)) {
        return res
          .status(400)
          .json({ success: false, message: "Invalid or missing tenant" });
      }
      tenant = await Tenant.findOne({ _id: tenantId, isActive: { $ne: false } });
    } else {
      const userId = req.user.userId || req.user._id || req.user.id;
      let resolvedUser = null;
      const getResolvedUser = async () => {
        if (!resolvedUser) {
          resolvedUser = await findUserByIdAcrossDbs(
            userId,
            req.user.tenantId || headerTenantId || null,
            { select: "tenants role primaryTenantId tenantId clientCode", lean: true },
          );
        }
        return resolvedUser;
      };

      // For tenant users:
      // If a headerTenantId was provided (e.g. multi-company switch), check if valid & authorized
      if (headerTenantId && mongoose.isValidObjectId(headerTenantId)) {
        const candidate = await Tenant.findOne({
          _id: headerTenantId,
          isActive: { $ne: false },
        });
        if (candidate) {
          const isOwner = String(candidate.createdBy) === String(userId);
          const resolved = await getResolvedUser();
          const dbUser = resolved?.user;
          const isMember =
            Array.isArray(dbUser?.tenants) &&
            dbUser.tenants.some((t) => String(t.tenantId) === String(headerTenantId));
          const isParentAdmin =
            dbUser?.role === "admin" &&
            candidate.parentTenantId &&
            String(candidate.parentTenantId) === String(dbUser?.primaryTenantId);

          if (
            isOwner ||
            isMember ||
            isParentAdmin ||
            String(headerTenantId) === String(req.user.tenantId)
          ) {
            tenant = candidate;
          }
        }
      }

      // If header was not provided, invalid, unauthorized, or stale from a previous user/developer session,
      // safely fall back to the user's authentic assigned tenantId!
      if (!tenant && req.user.tenantId && mongoose.isValidObjectId(req.user.tenantId)) {
        tenant = await Tenant.findOne({
          _id: req.user.tenantId,
          isActive: { $ne: false },
        });
      }

      // Fallback by clientCode (e.g. dedicated/external DB users whose stored tenantId predated a main DB reset)
      if (!tenant && req.user.clientCode) {
        const cleanCode = String(req.user.clientCode).trim().toUpperCase();
        if (cleanCode) {
          tenant = await Tenant.findOne({
            clientCode: cleanCode,
            isActive: { $ne: false },
          });
        }
      }

      // Final fallback via dedicated/central user resolution
      if (!tenant && userId) {
        const resolved = await getResolvedUser();
        if (resolved?.tenant && resolved.tenant.isActive !== false) {
          tenant = resolved.tenant;
        } else if (resolved?.user?.primaryTenantId) {
          tenant = await Tenant.findOne({
            _id: resolved.user.primaryTenantId,
            isActive: { $ne: false },
          });
        } else if (resolved?.user?.clientCode) {
          tenant = await Tenant.findOne({
            clientCode: String(resolved.user.clientCode).trim().toUpperCase(),
            isActive: { $ne: false },
          });
        }
      }
    }

    if (!tenant) {
      return res
        .status(404)
        .json({ success: false, message: "Tenant not found or inactive" });
    }

    if (["suspended", "cancelled"].includes(tenant.status)) {
      return res
        .status(403)
        .json({ success: false, message: `Tenant is ${tenant.status}` });
    }

    await ensureTenantConnection(tenant);

    req.tenant = tenant;
    req.tenantId = tenant._id;
    next();
  } catch (e) {
    next(e);
  }
};

module.exports = resolveTenant;
