const express = require("express");
const verifyToken = require("../../middleware/authMiddleware");
const resolveTenant = require("../../middleware/tenantMiddleware");
const ctrl = require("./fixedAsset.controller");

const router = express.Router();
router.use(verifyToken, resolveTenant);

router.get("/", ctrl.list);
router.post("/", ctrl.create);
router.post("/run-depreciation", ctrl.runDep);
router.post("/:id/dispose", ctrl.dispose);

module.exports = router;
