const jwt = require("jsonwebtoken");
const { findUserByIdAcrossDbs } = require("../tenancy/tenantUserResolver");
const { getEffectiveUserPermissions } = require("../utils/permissions");

const verifyToken = async (req, res, next) => {
  try {
    const authorization = req.headers.authorization;

    if (!authorization?.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        message: "Authentication token required",
      });
    }

    const token = authorization.slice(7).trim();

    if (!token) {
      return res.status(401).json({
        success: false,
        message: "Authentication token required",
      });
    }

    if (!process.env.JWT_SECRET) {
      console.error("JWT_SECRET is missing from backend environment");

      return res.status(500).json({
        success: false,
        message: "Authentication configuration error",
      });
    }

    let decoded;

    try {
      decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch (error) {
      console.error("JWT verification failed:", error.name, error.message);

      return res.status(401).json({
        success: false,
        message:
          error.name === "TokenExpiredError"
            ? "Token expired"
            : error.name === "JsonWebTokenError"
              ? "Invalid authentication token"
              : "Token verification failed",
      });
    }

    const userId = decoded.userId || decoded.id || decoded._id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Token payload is missing user identifier",
      });
    }

    const resolved = await findUserByIdAcrossDbs(userId, decoded.tenantId || null);
    const user = resolved?.user;

    if (!user) {
      return res.status(401).json({
        success: false,
        message: "User not found",
      });
    }

    if (!user.isActive) {
      return res.status(403).json({
        success: false,
        message: "User account is inactive",
      });
    }

    const effectiveTenantId =
      resolved?.inTenantDb && resolved?.tenant?._id
        ? resolved.tenant._id
        : user.tenantId || resolved?.tenant?._id || decoded.tenantId || null;
    const effectiveClientCode =
      user.clientCode || resolved?.tenant?.clientCode || decoded.clientCode || null;

    req.user = {
      userId: user._id,
      name: user.name,
      email: user.email,
      username: user.username,
      platformRole: user.platformRole,
      role: user.role,
      tenantId: effectiveTenantId,
      clientCode: effectiveClientCode,
      developerCode: user.developerCode,
      hasCustomPermissions: Boolean(user.hasCustomPermissions),
      tourCompleted: Boolean(user.tourCompleted),
      permissions: getEffectiveUserPermissions(user),
    };

    next();
  } catch (error) {
    console.error("Authentication middleware error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Authentication failed",
    });
  }
};

module.exports = verifyToken;
