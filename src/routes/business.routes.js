const express = require("express");
const verifyToken = require("../middleware/authMiddleware");
const requirePermission = require("../middleware/permissionMiddleware");
const {
  getMyBusinesses,
  createMyBusiness,
  switchBusiness,
} = require("../controllers/businessController");

const router = express.Router();

router.use(verifyToken);

// List user's businesses
router.get("/my-businesses", getMyBusinesses);

// Create new business (Admin / Developer only)
router.post("/", requirePermission.requireAdminOrPlatform, createMyBusiness);

// Switch active business
router.post("/switch", switchBusiness);

module.exports = router;
