const express = require("express");
const verifyToken = require("../../middleware/authMiddleware");
const resolveTenant = require("../../middleware/tenantMiddleware");
const requirePermission = require("../../middleware/permissionMiddleware");
const c = require("./transporter.controller");
const v = require("./transporter.validation");

const router = express.Router();

router.use(verifyToken, resolveTenant);

router.get(
  "/",
  requirePermission("transporter.view"),
  v.validateListTransporters,
  c.getTransporters,
);

router.post(
  "/",
  requirePermission("transporter.create"),
  v.validateCreateTransporter,
  c.createTransporter,
);

router.get(
  "/:id",
  requirePermission("transporter.view"),
  v.validateTransporterParams,
  c.getTransporterById,
);

router.put(
  "/:id",
  requirePermission("transporter.update"),
  v.validateTransporterParams,
  v.validateUpdateTransporter,
  c.updateTransporter,
);

router.delete(
  "/:id",
  requirePermission("transporter.delete"),
  v.validateTransporterParams,
  c.deleteTransporter,
);

module.exports = router;
