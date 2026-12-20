const express = require("express");
const verifyToken = require("../../middleware/authMiddleware");
const resolveTenant = require("../../middleware/tenantMiddleware");
const requirePermission = require("../../middleware/permissionMiddleware");
const ctrl = require("./priceList.controller");

const router = express.Router();
router.use(verifyToken, resolveTenant);

router.get("/", requirePermission("priceList.view"), ctrl.list);
router.get("/resolve", requirePermission("priceList.view"), ctrl.resolveBulk);
router.post("/", requirePermission("priceList.manage"), ctrl.create);
router.put("/:id", requirePermission("priceList.manage"), ctrl.update);
router.delete("/:id", requirePermission("priceList.manage"), ctrl.remove);

module.exports = router;
