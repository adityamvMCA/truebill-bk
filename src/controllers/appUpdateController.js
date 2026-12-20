const fs = require("fs");
const path = require("path");
const User = require("../models/User");
const Tenant = require("../models/Tenant");
const AppRelease = require("../models/AppRelease");
const APP_VERSION = require("../config/appVersion");
const NotificationService = require("../services/notificationService");
const { getActiveUsersForTenantIds } = require("../tenancy/tenantUserResolver");

const DOWNLOADS_DIR =
  process.env.DOWNLOADS_DIR || path.resolve(__dirname, "../../downloads");

const compareSemver = (a = "0.0.0", b = "0.0.0") => {
  const pa = String(a).split("+")[0].split("-")[0].split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split("+")[0].split("-")[0].split(".").map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i += 1) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
};

const findLatestLocalApk = () => {
  try {
    if (!fs.existsSync(DOWNLOADS_DIR)) return "";
    const files = fs
      .readdirSync(DOWNLOADS_DIR)
      .filter((f) => f.toLowerCase().endsWith(".apk"))
      .sort()
      .reverse();
    if (files.includes("truebill-latest.apk")) return "truebill-latest.apk";
    return files[0] || "";
  } catch {
    return "";
  }
};

const isUrlAvailableOnDisk = (url) => {
  try {
    const match = String(url || "").match(/\/downloads\/([^/?#]+)$/i);
    if (!match?.[1]) return Boolean(url);
    return fs.existsSync(path.join(DOWNLOADS_DIR, decodeURIComponent(match[1])));
  } catch {
    return false;
  }
};

const getAndroidVersionPayload = async () => {
  const fallback = APP_VERSION.android || {
    latestVersion: "1.0.0",
    minimumVersion: "1.0.0",
    updateRequired: false,
    downloadUrl: "",
  };

  try {
    const dbRelease = await AppRelease.findOne({ platform: "android" }).lean();
    if (!dbRelease) {
      return {
        ...fallback,
        apkAvailable:
          isUrlAvailableOnDisk(fallback.downloadUrl) ||
          Boolean(findLatestLocalApk()),
      };
    }

    if (compareSemver(fallback.latestVersion, dbRelease.latestVersion) > 0) {
      return {
        ...fallback,
        apkAvailable:
          isUrlAvailableOnDisk(fallback.downloadUrl) ||
          Boolean(findLatestLocalApk()),
      };
    }

    const rawUrl = dbRelease.downloadUrl || fallback.downloadUrl;
    const downloadUrl = String(rawUrl || "").replace(/\/api\/downloads\//i, "/downloads/");
    return {
      latestVersion: dbRelease.latestVersion,
      minimumVersion: dbRelease.minimumVersion || fallback.minimumVersion || "1.0.0",
      buildNumber: dbRelease.buildNumber || 0,
      updateRequired: Boolean(dbRelease.updateRequired),
      downloadUrl,
      releaseNotes: dbRelease.releaseNotes || "",
      publishedAt: dbRelease.publishedAt,
      apkAvailable:
        isUrlAvailableOnDisk(downloadUrl) || Boolean(findLatestLocalApk()),
    };
  } catch {
    return {
      ...fallback,
      apkAvailable:
        isUrlAvailableOnDisk(fallback.downloadUrl) ||
        Boolean(findLatestLocalApk()),
    };
  }
};

const dispatchUpdateNotifications = async (releaseInfo) => {
  const centralUsers = await User.find({
    isActive: true,
    tenantId: { $exists: true, $ne: null },
  })
    .select("_id tenantId")
    .lean();

  const deduped = new Map();
  for (const u of centralUsers) {
    deduped.set(String(u._id), { _id: u._id, tenantId: u.tenantId });
  }

  const readyTenants = await Tenant.find({
    isActive: true,
    storageMode: "DEDICATED",
    provisioningStatus: "READY",
  })
    .select("+externalMongoUriEncrypted")
    .lean();

  for (const t of readyTenants) {
    try {
      const tUsers = await getActiveUsersForTenantIds(t);
      for (const u of tUsers) {
        deduped.set(String(u._id), { _id: u._id, tenantId: t._id });
      }
    } catch {
      // ignore unreachable external clusters during push broadcast
    }
  }

  const users = Array.from(deduped.values());

  let created = 0;
  let skipped = 0;

  for (const user of users) {
    const notification = await NotificationService.sendAppUpdateNotification({
      tenantId: user.tenantId,
      userId: user._id,
      latestVersion: releaseInfo.latestVersion,
      minimumVersion: releaseInfo.minimumVersion,
      updateRequired: releaseInfo.updateRequired,
      downloadUrl: releaseInfo.downloadUrl,
    });

    if (notification) created += 1;
    else skipped += 1;
  }

  return {
    latestVersion: releaseInfo.latestVersion,
    usersProcessed: users.length,
    notificationsCreated: created,
    skippedByPreference: skipped,
  };
};

const notifyAndroidAppUpdate = async (req, res, next) => {
  try {
    const current = await getAndroidVersionPayload();
    const body = req.body || {};
    const releaseInfo = {
      latestVersion: body.latestVersion || current.latestVersion,
      minimumVersion: body.minimumVersion || current.minimumVersion,
      updateRequired:
        body.updateRequired !== undefined ? Boolean(body.updateRequired) : current.updateRequired,
      downloadUrl: body.downloadUrl || current.downloadUrl,
    };

    const stats = await dispatchUpdateNotifications(releaseInfo);

    return res.status(200).json({
      success: true,
      message: "App update notifications sent",
      data: stats,
    });
  } catch (error) {
    next(error);
  }
};

const publishAndroidRelease = async (req, res, next) => {
  try {
    const body = req.body || {};
    const version = String(body.version || body.latestVersion || "").trim();
    if (!version) {
      return res.status(400).json({
        success: false,
        message: "version (e.g. 1.0.66) is required",
      });
    }

    const minimumVersion = String(
      body.minimumVersion || APP_VERSION.android?.minimumVersion || "1.0.0",
    ).trim();
    const updateRequired =
      body.updateRequired === true || body.updateRequired === "true";
    const buildNumber = Number(body.buildNumber) || 0;
    const releaseNotes = String(body.releaseNotes || "").trim();

    let downloadUrl = String(body.downloadUrl || "").trim();
    let fileName = "";
    let fileSizeBytes = 0;

    const resolvePublicOrigin = () =>
      String(process.env.PUBLIC_API_ORIGIN || `${req.protocol}://${req.get("host")}`)
        .trim()
        .replace(/\/+$/, "")
        .replace(/\/api$/i, "");

    if (req.file) {
      fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
      const safeVer = version.replace(/[^a-zA-Z0-9._-]/g, "");
      fileName = `truebill-${safeVer}.apk`;
      const versionedPath = path.join(DOWNLOADS_DIR, fileName);
      const latestPath = path.join(DOWNLOADS_DIR, "truebill-latest.apk");

      fs.writeFileSync(versionedPath, req.file.buffer);
      fs.writeFileSync(latestPath, req.file.buffer);
      fileSizeBytes = req.file.size || req.file.buffer.length;

      if (!downloadUrl) {
        downloadUrl = `${resolvePublicOrigin()}/downloads/${fileName}`;
      }
    }

    if (!downloadUrl) {
      downloadUrl = `${resolvePublicOrigin()}/downloads/truebill-${version}.apk`;
    }

    const saved = await AppRelease.findOneAndUpdate(
      { platform: "android" },
      {
        $set: {
          platform: "android",
          latestVersion: version,
          minimumVersion,
          buildNumber,
          updateRequired,
          downloadUrl,
          fileName,
          fileSizeBytes,
          releaseNotes,
          publishedAt: new Date(),
        },
      },
      { upsert: true, new: true },
    ).lean();

    let notificationStats = null;
    const shouldNotify =
      body.notifyUsers === undefined ||
      body.notifyUsers === true ||
      body.notifyUsers === "true";

    if (shouldNotify) {
      notificationStats = await dispatchUpdateNotifications(saved);
    }

    return res.status(200).json({
      success: true,
      message: `Published Android version ${version}`,
      data: saved,
      notifications: notificationStats,
    });
  } catch (error) {
    return next(error);
  }
};

module.exports = {
  DOWNLOADS_DIR,
  getAndroidVersionPayload,
  notifyAndroidAppUpdate,
  publishAndroidRelease,
};
