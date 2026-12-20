const express = require("express");
const verifyToken = require("../../middleware/authMiddleware");
const resolveTenant = require("../../middleware/tenantMiddleware");
const requirePermission = require("../../middleware/permissionMiddleware");
const ctrl = require("./fixedAsset.controller");

const router = express.Router();
router.use(verifyToken, resolveTenant);

router.get("/", requirePermission("fixedAsset.view"), ctrl.list);
router.post("/", requirePermission("fixedAsset.manage"), ctrl.create);
router.post("/run-depreciation", requirePermission("fixedAsset.manage"), ctrl.runDep);
router.post("/:id/dispose", requirePermission("fixedAsset.manage"), ctrl.dispose);

module.exports = router;
