const express = require("express");
const verifyToken = require("../../middleware/authMiddleware");
const resolveTenant = require("../../middleware/tenantMiddleware");
const ctrl = require("./paymentReminder.controller");

const router = express.Router();
router.use(verifyToken, resolveTenant);

router.get("/dashboard", ctrl.dashboard);
router.put("/config", ctrl.updateConfig);
router.post("/send/:invoiceId", ctrl.sendOne);
router.post("/run-overdue", ctrl.runAll);

module.exports = router;
