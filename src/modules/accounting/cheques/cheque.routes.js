const express = require("express");
const verifyToken = require("../../../middleware/authMiddleware");
const resolveTenant = require("../../../middleware/tenantMiddleware");
const requirePermission = require("../../../middleware/permissionMiddleware");
const ctrl = require("./cheque.controller");

const router = express.Router();
router.use(verifyToken, resolveTenant);

router.get("/", requirePermission("cheque.view"), ctrl.list);
router.post("/", requirePermission("cheque.manage"), ctrl.create);
router.post("/:id/deposit", requirePermission("cheque.manage"), ctrl.deposit);
router.post("/:id/clear", requirePermission("cheque.manage"), ctrl.clear);
router.post("/:id/bounce", requirePermission("cheque.manage"), ctrl.bounce);
router.post("/:id/cancel", requirePermission("cheque.manage"), ctrl.cancel);

module.exports = router;
