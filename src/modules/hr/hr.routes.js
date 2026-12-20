const express = require("express");
const hr = require("./hr.controller");
const verifyToken = require("../../middleware/authMiddleware");
const resolveTenant = require("../../middleware/tenantMiddleware");
const requirePermission = require("../../middleware/permissionMiddleware");

const router = express.Router();

router.use(verifyToken, resolveTenant);

// Employee routes
router.get("/employees", requirePermission("hr.view"), hr.getEmployees);
router.post("/employees", requirePermission("hr.manage"), hr.createEmployee);
router.get("/employees/:id", requirePermission("hr.view"), hr.getEmployeeById);
router.put("/employees/:id", requirePermission("hr.manage"), hr.updateEmployee);
router.delete("/employees/:id", requirePermission("hr.manage"), hr.deleteEmployee);

// Payroll & Salary Slip routes
router.get("/payroll", requirePermission("hr.view"), hr.getSalarySlips);
router.post("/payroll/generate", requirePermission("hr.manage"), hr.generatePayroll);
router.get("/payroll/:id", requirePermission("hr.view"), hr.getSalarySlipById);
router.put("/payroll/:id/pay", requirePermission("hr.manage"), hr.markSalaryPaid);
router.delete("/payroll/:id", requirePermission("hr.manage"), hr.deleteSalarySlip);

module.exports = router;
