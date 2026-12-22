const express = require("express");
const verifyToken = require("../../middleware/authMiddleware");
const resolveTenant = require("../../middleware/tenantMiddleware");
const requirePermission = require("../../middleware/permissionMiddleware");
const ctrl = require("./paymentReminder.controller");

const router = express.Router();
router.use(verifyToken, resolveTenant);

router.get("/dashboard", requirePermission("paymentReminder.view"), ctrl.dashboard);
router.put("/config", requirePermission("paymentReminder.manage"), ctrl.updateConfig);
router.post("/send/:invoiceId", requirePermission("paymentReminder.manage"), ctrl.sendOne);
router.post("/run-overdue", requirePermission("paymentReminder.manage"), ctrl.runAll);
router.post("/payment-link/:invoiceId", requirePermission("paymentReminder.manage"), ctrl.createPayLink);
router.post("/payment-link/:invoiceId/sync", requirePermission("paymentReminder.manage"), ctrl.syncPayLink);

module.exports = router;
