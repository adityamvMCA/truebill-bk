const mongoose = require("mongoose");
const DeviceToken = require("../models/DeviceToken");

const resolveTokenContext = (req) => {
  const userId = req.user?.userId || req.user?.id || req.user?._id;
  const headerTenant =
    req.headers?.["x-tenant-id"] || req.headers?.["x-selected-tenant-id"];
  const rawTenant =
    req.tenantId ||
    (headerTenant && mongoose.isValidObjectId(headerTenant) ? headerTenant : null) ||
    req.user?.tenantId ||
    req.user?.primaryTenantId ||
    null;
  const tenantId =
    rawTenant && mongoose.isValidObjectId(rawTenant) ? rawTenant : null;
  return { tenantId, userId };
};

const registerDeviceToken = async (req, res, next) => {
  try {
    const { tenantId, userId } = resolveTokenContext(req);
    const { token, platform, browser = null } = req.body;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authenticated user is required",
      });
    }

    if (!token) {
      return res.status(400).json({
        success: false,
        message: "Device token is required",
      });
    }

    if (!["ANDROID", "WEB"].includes(platform)) {
      return res.status(400).json({
        success: false,
        message: "Platform must be ANDROID or WEB",
      });
    }

    const deviceToken = await DeviceToken.findOneAndUpdate(
      { token },
      {
        $set: {
          ...(tenantId ? { tenantId } : {}),
          userId,
          platform,
          browser,
          isActive: true,
          lastUsedAt: new Date(),
        },
      },
      {
        new: true,
        upsert: true,
        setDefaultsOnInsert: true,
      },
    );

    return res.status(200).json({
      success: true,
      data: deviceToken,
    });
  } catch (error) {
    next(error);
  }
};

const getDeviceTokens = async (req, res, next) => {
  try {
    const { tenantId, userId } = resolveTokenContext(req);

    const filter = {
      userId,
      isActive: true,
      ...(tenantId ? { tenantId } : {}),
    };
    const tokens = await DeviceToken.find(filter).sort({ updatedAt: -1 });

    return res.status(200).json({
      success: true,
      data: tokens,
    });
  } catch (error) {
    next(error);
  }
};

const deactivateDeviceToken = async (req, res, next) => {
  try {
    const { userId } = resolveTokenContext(req);
    const { id } = req.params;

    const deviceToken = await DeviceToken.findOneAndUpdate(
      {
        _id: id,
        userId,
      },
      {
        $set: {
          isActive: false,
        },
      },
      {
        new: true,
      },
    );

    if (!deviceToken) {
      return res.status(404).json({
        success: false,
        message: "Device token not found",
      });
    }

    return res.status(200).json({
      success: true,
      data: deviceToken,
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  registerDeviceToken,
  getDeviceTokens,
  deactivateDeviceToken,
};
