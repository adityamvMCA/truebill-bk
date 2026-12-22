const express = require("express");
const requirePermission = require("../../../middleware/permissionMiddleware");
const { validateSalesInvoiceParams } = require("../salesInvoice.validation");
const controller = require("./eInvoice.controller");

const router = express.Router({ mergeParams: true });

router.get(
  "/export",
  requirePermission("salesInvoice.view"),
  validateSalesInvoiceParams,
  controller.exportNicJson,
);

router.post(
  "/record",
  requirePermission("salesInvoice.post"),
  validateSalesInvoiceParams,
  controller.recordGenerated,
);

router.post(
  "/generate-gsp",
  requirePermission("salesInvoice.post"),
  validateSalesInvoiceParams,
  controller.generateViaGsp,
);

router.post(
  "/cancel",
  requirePermission("salesInvoice.post"),
  validateSalesInvoiceParams,
  controller.cancelEInvoice,
);

module.exports = router;
