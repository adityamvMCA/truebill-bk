const express = require("express");
const verifyToken = require("../middleware/authMiddleware");
const resolveTenant = require("../middleware/tenantMiddleware");
const requirePermission = require("../middleware/permissionMiddleware");
const {
  getBranches,
  createBranch,
  updateBranch,
  deleteBranch,
} = require("../controllers/branchController");

const router = express.Router();

router.use(verifyToken, resolveTenant);

router.get("/", getBranches);
router.post("/", requirePermission("branch.manage"), createBranch);
router.put("/:branchId", requirePermission("branch.manage"), updateBranch);
router.delete("/:branchId", requirePermission("branch.manage"), deleteBranch);

module.exports = router;
