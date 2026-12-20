const { ROLE_PERMISSIONS } = require("../config/constants");

const isFullAccessUser = (user) =>
  !!user &&
  (user.platformRole === "developer" ||
    user.platformRole === "support" ||
    String(user.role || "").toLowerCase() === "admin");

const getRolePermissions = (role) => {
  const key = String(role || "").toLowerCase();
  return ROLE_PERMISSIONS[key] || [];
};

const getEffectiveUserPermissions = (user) => {
  if (!user) return [];
  if (isFullAccessUser(user)) {
    return getRolePermissions("admin");
  }
  if (user.hasCustomPermissions === true) {
    return Array.isArray(user.permissions) ? user.permissions : [];
  }
  if (Array.isArray(user.permissions) && user.permissions.length > 0) {
    return user.permissions;
  }
  return getRolePermissions(user.role);
};

const hasPermission = (user, permission) => {
  if (!user) return false;
  if (isFullAccessUser(user)) return true;

  // Strict enforcement: when user has custom/assigned permissions, do NOT fall back to broader role defaults
  const effective = getEffectiveUserPermissions(user);
  return effective.includes(permission);
};

module.exports = {
  isFullAccessUser,
  getRolePermissions,
  getEffectiveUserPermissions,
  hasPermission,
};
