const express = require("express");
const multer = require("multer");
const {
  notifyAndroidAppUpdate,
  publishAndroidRelease,
  getAndroidVersionPayload,
} = require("../controllers/appUpdateController");
const requireInternalNotificationSecret = require("../middleware/internalNotificationMiddleware");

const router = express.Router();

const uploadApk = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 150 * 1024 * 1024 },
});

router.get("/latest", async (req, res, next) => {
  try {
    const data = await getAndroidVersionPayload();
    return res.json({ success: true, data });
  } catch (err) {
    return next(err);
  }
});

router.post(
  "/notify",
  requireInternalNotificationSecret,
  notifyAndroidAppUpdate,
);

router.post(
  "/publish",
  requireInternalNotificationSecret,
  publishAndroidRelease,
);

router.post(
  "/upload-apk",
  requireInternalNotificationSecret,
  uploadApk.single("apk"),
  publishAndroidRelease,
);

module.exports = router;
