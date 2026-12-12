const express = require("express");
const verifyToken = require("../../../middleware/authMiddleware");
const resolveTenant = require("../../../middleware/tenantMiddleware");
const ctrl = require("./cheque.controller");

const router = express.Router();
router.use(verifyToken, resolveTenant);

router.get("/", ctrl.list);
router.post("/", ctrl.create);
router.post("/:id/deposit", ctrl.deposit);
router.post("/:id/clear", ctrl.clear);
router.post("/:id/bounce", ctrl.bounce);
router.post("/:id/cancel", ctrl.cancel);

module.exports = router;
