const express = require("express");
const verifyToken = require("../../../middleware/authMiddleware");
const resolveTenant = require("../../../middleware/tenantMiddleware");
const ctrl = require("./yearClosing.controller");

const router = express.Router();
router.use(verifyToken, resolveTenant);

router.get("/preview", ctrl.preview);
router.post("/close", ctrl.closeYear);
router.get("/tally-xml", ctrl.downloadTallyXml);
router.get("/ca-pack", ctrl.caPack);

module.exports = router;
