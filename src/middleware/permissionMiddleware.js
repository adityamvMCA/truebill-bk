const { hasPermission, isFullAccessUser } = require("../utils/permissions");

const requirePermission = (permission) => (req, res, next) => {
  if (!hasPermission(req.user, permission)) {
    return res.status(403).json({
      success: false,
      message: "You do not have permission to perform this action",
    });
  }
  next();
};

requirePermission.requireAdminOrPlatform = (req, res, next) => {
  if (!isFullAccessUser(req.user)) {
    return res.status(403).json({
      success: false,
      message: "Administrator access is required for this action",
    });
  }
  next();
};

module.exports = requirePermission;
