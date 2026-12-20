const express = require("express");
const verifyToken = require("../../../middleware/authMiddleware");
const resolveTenant = require("../../../middleware/tenantMiddleware");
const requirePermission = require("../../../middleware/permissionMiddleware");
const ctrl = require("./budget.controller");

const router = express.Router();
router.use(verifyToken, resolveTenant);

router.get("/", requirePermission("budget.view"), ctrl.list);
router.post("/", requirePermission("budget.manage"), ctrl.create);
router.put("/:id", requirePermission("budget.manage"), ctrl.update);
router.delete("/:id", requirePermission("budget.manage"), ctrl.remove);

module.exports = router;
