const express = require("express");
const verifyToken = require("../../../middleware/authMiddleware");
const resolveTenant = require("../../../middleware/tenantMiddleware");
const requirePermission = require("../../../middleware/permissionMiddleware");
const ctrl = require("./yearClosing.controller");

const router = express.Router();
router.use(verifyToken, resolveTenant);

router.get("/preview", requirePermission("yearClosing.view"), ctrl.preview);
router.post("/close", requirePermission("yearClosing.close"), ctrl.closeYear);
router.get("/tally-xml", requirePermission("yearClosing.view"), ctrl.downloadTallyXml);
router.get("/ca-pack", requirePermission("yearClosing.view"), ctrl.caPack);

module.exports = router;
