const express = require("express");
const verifyToken = require("../../middleware/authMiddleware");
const resolveTenant = require("../../middleware/tenantMiddleware");
const ctrl = require("./priceList.controller");

const router = express.Router();
router.use(verifyToken, resolveTenant);

router.get("/", ctrl.list);
router.get("/resolve", ctrl.resolveBulk);
router.post("/", ctrl.create);
router.put("/:id", ctrl.update);
router.delete("/:id", ctrl.remove);

module.exports = router;
