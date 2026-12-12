const express = require("express");
const requirePermission = require("../../../middleware/permissionMiddleware");
const controller = require("./recurringInvoice.controller");

const router = express.Router();

router.get("/", requirePermission("salesInvoice.view"), controller.listProfiles);
router.post("/", requirePermission("salesInvoice.create"), controller.createProfile);
router.post("/run-due", requirePermission("salesInvoice.create"), controller.runDue);
router.patch("/:id/status", requirePermission("salesInvoice.update"), controller.updateStatus);
router.post("/:id/generate", requirePermission("salesInvoice.create"), controller.generateNow);
router.delete("/:id", requirePermission("salesInvoice.delete"), controller.deleteProfile);

module.exports = router;
