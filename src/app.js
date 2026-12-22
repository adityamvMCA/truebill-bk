const express = require("express");
const fs = require("fs");
const path = require("path");
const cors = require("cors");
const helmet = require("helmet");
const morgan = require("morgan");
const rateLimit = require("express-rate-limit");
const authRoutes = require("./routes/authRoutes");
const tenantRoutes = require("./routes/tenantRoutes");
// const customerRoutes = require("./routes/customerRoutes");
const customerRoutes = require("./modules/customers/customer.routes");
const ledgerRoutes = require("./routes/ledgerRoutes");
const errorHandler = require("./middleware/errorHandler");
const appVersion = require("./config/appVersion");
const {
  DOWNLOADS_DIR,
  getAndroidVersionPayload,
} = require("./controllers/appUpdateController");
const notificationRoutes = require("./routes/notificationRoutes");
const deviceTokenRoutes = require("./routes/deviceTokenRoutes");
const notificationPreferenceRoutes = require("./routes/notificationPreferenceRoutes");
const menuRoutes = require("./routes/menuRoutes");
const appUpdateRoutes = require("./routes/appUpdateRoutes");
const developerEmailRoutes = require("./routes/developerEmail.routes");
const developerBackupRoutes = require("./routes/developerBackup.routes");
const developerWhatsAppRoutes = require("./routes/developerWhatsApp.routes");
const tenantBackupRoutes = require("./routes/tenantBackup.routes");
const verifyToken = require("./middleware/authMiddleware");
const { getPublicBackupStatus } = require("./services/backup/dbBackup.service");
const accountingRoutes = require("./modules/accounting/accounting.routes");
const productRoutes = require("./modules/products/product.routes");
const stockMovementRoutes = require("./modules/stock-movements/stockMovement.routes");
const supplierRoutes = require("./modules/suppliers/supplier.routes");
const ledgerGroupRoutes = require("./modules/accounting/ledger-groups/ledgerGroup.routes");
const purchaseBillRoutes = require("./modules/purchase-bills/purchaseBill.routes");
const supplierPaymentRoutes = require("./modules/supplier-payments/supplierPayment.routes");
const salesInvoiceRoutes = require("./modules/sales-invoices/salesInvoice.routes");
const customerReceiptRoutes = require("./modules/customer-receipts/customerReceipt.routes");
const bankRoutes = require("./modules/banks/bank.routes");
const outstandingRoutes = require("./modules/outstanding/outstanding.routes");
const salesQuotationRoutes = require("./modules/sales-quotations/salesQuotation.routes");
const salesOrderRoutes = require("./modules/sales-orders/salesOrder.routes");
const deliveryNoteRoutes = require("./modules/delivery-notes/deliveryNote.routes");
const transporterRoutes = require("./modules/transporters/transporter.routes");
const salesReturnRoutes = require("./modules/sales-returns/salesReturn.routes");
const taxConfigurationRoutes = require("./modules/accounting/taxconfiguration/taxConfiguration.routes");
const gstSummaryRoutes = require("./modules/accounting/gstsummary/gstSummary.routes");
const gstrReportsRoutes = require("./modules/accounting/gstrReports/gstrReports.routes");
const bankReconciliationRoutes = require("./modules/accounting/bankreconciliation/bankReconciliation.routes");
const trialBalanceRoutes = require("./modules/accounting/journals/trialBalance/trialBalance.routes");
const outcustsupRoutes = require("./modules/accounting/oustanding/outstanding.routes");
const purchaseRequisitionRoutes = require("./modules/purchase-requisitions/purchaseRequisition.routes");
const purchaseRfqRoutes = require("./modules/purchase-rfqs/purchaseRfq.routes");
const supplierQuotationRoutes = require("./modules/supplier-quotations/supplierQuotation.routes");
const quotationComparisonRoutes = require("./modules/quotation-comparison/quotationComparison.routes");
const purchaseOrderRoutes = require("./modules/purchase-orders/purchaseOrder.routes");
const goodsReceiptRoutes = require("./modules/goods-receipts/goodsReceipt.routes");
const purchaseReturnRoutes = require("./modules/purchase-returns/purchaseReturn.routes");
const productCategoryRoutes = require("./modules/Inventory/product-categories/productCategory.routes");
const productUnitRoutes = require("./modules/Inventory/product-units/productUnit.routes");
const productBrandRoutes = require("./modules/Inventory/product-brands/productBrand.routes");
const taxRateRoutes = require("./modules/tax-rates/taxRate.routes");
const stockAdjustmentRoutes = require("./modules/Inventory/stock-adjustments/stockAdjustment.routes");
const stockAlertRoutes = require("./modules/Inventory/stock-alerts/stockAlert.routes");
const stockValuationRoutes = require("./modules/Inventory/stock-valuation/stockValuation.routes");
const warehouseRoutes = require("./modules/Inventory/warehouses/warehouse.routes");
const warehouseStockRoutes = require("./modules/Inventory/warehouse-stock/warehouseStock.routes");
const stockTransferRoutes = require("./modules/Inventory/stock-transfers/stockTransfer.routes");
const expenseRoutes = require("./modules/accounting/Expenses/expense.routes");
const noteRoutes = require("./modules/accounting/Note/note.routes");
const tdsRoutes = require("./modules/accounting/tds/tds.routes");
const hsnSacCodeRoutes = require("./modules/Inventory/hsn-sac-codes/hsnSacCode.routes");
const auditTrailRoutes = require("./modules/accounting/audittrail/auditTrail.routes");
const plRoutes = require("./modules/accounting/ProfitLoss/profitLoss.routes");
const documentShareRoutes = require("./services/documents/documentShare.routes");
const printTemplateRoutes = require("./modules/messaging/printTemplate.routes");
const messagingSettingsRoutes = require("./modules/messaging/messagingSettings.routes");
const hrRoutes = require("./modules/hr/hr.routes");
const {
  data: publicDocumentData,
} = require("./services/documents/publicDocument.controller");
const webhook = require("./controllers/whatsappWebhook.controller");
const razorpayGateway = require("./modules/payment-reminders/razorpayGateway.service");

// BARCODE
const barcodeRoutes = require("./modules/barcode/barcode.routes");
const registerScannerSocket = require("./modules/barcode/scanner.socket");

// LOGISTICS & FLEET TRACKING
const logisticsRoutes = require("./modules/logistics/logistics.routes");
const registerLogisticsSocket = require("./modules/logistics/logistics.socket");
const Tenant = require("./models/Tenant"); // ADAPT: path of your Tenant model
const {
  getReadyTenantConnection,
  ensureTenantConnection,
} = require("./tenancy/tenantConnectionManager");
const {
  getTenantAccountingModels,
} = require("./tenancy/tenantAccountingModels");

const http = require("http");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);

const allowedOrigins = process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.split(",").map((x) => x.trim())
  : [];

const isAllowedOrigin = (origin) =>
  !origin ||
  allowedOrigins.length === 0 ||
  allowedOrigins.includes(origin) ||
  origin === "capacitor://localhost" ||
  origin === "http://localhost" ||
  origin === "https://localhost" ||
  origin === "https://truebill.trustiqtech.com";

const io = new Server(server, {
  cors: {
    // same rule as the REST API, so the Android app (capacitor://localhost) can connect
    origin: (origin, callback) =>
      isAllowedOrigin(origin)
        ? callback(null, true)
        : callback(new Error("Not allowed by CORS")),
    credentials: true,
  },
});
app.set("io", io);

app.set("trust proxy", 1);

app.use(helmet());

app.use(
  cors({
    origin: (origin, callback) => {
      if (isAllowedOrigin(origin)) {
        return callback(null, true);
      }

      return callback(new Error("Not allowed by CORS"));
    },

    credentials: true,

    // Allow frontend Axios to read backend time and rate-limit headers.
    exposedHeaders: [
      "Date",
      "Retry-After",
      "RateLimit",
      "RateLimit-Policy",
      "RateLimit-Reset",
      "X-RateLimit-Reset",
    ],
  }),
);

app.use(
  express.json({
    limit: "10mb",
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);

app.use(
  express.urlencoded({
    extended: true,
    limit: "10mb",
  }),
);

if (process.env.NODE_ENV !== "test") {
  app.use(morgan("dev"));
}

// app.use(
//   "/api",
//   rateLimit({
//     windowMs: 15 * 60 * 1000,
//     limit: 300,
//     standardHeaders: "draft-8",
//     legacyHeaders: false,
//   }),
// );

app.get("/", (req, res) =>
  res.status(200).json({
    success: true,
    message: "TrustIQ ERP API is running",
    health: "/api/health",
    time: new Date().toISOString(),
  }),
);

app.get("/api/health", (req, res) =>
  res.json({
    success: true,
    message: "TrustIQ ERP API is running",
    time: new Date().toISOString(),
  }),
);

fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
const downloadsStatic = express.static(DOWNLOADS_DIR, {
  setHeaders: (res, filePath) => {
    if (path.extname(filePath).toLowerCase() === ".apk") {
      res.setHeader("Content-Type", "application/vnd.android.package-archive");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${path.basename(filePath)}"`,
      );
      res.setHeader("Cache-Control", "public, max-age=300");
    }
  },
});

const downloadsFallbackHandler = async (req, res) => {
  try {
    const files = fs
      .readdirSync(DOWNLOADS_DIR)
      .filter((f) => f.toLowerCase().endsWith(".apk"))
      .sort()
      .reverse();
    const fallbackApk = files.includes("truebill-latest.apk")
      ? "truebill-latest.apk"
      : files[0];
    if (fallbackApk) {
      res.setHeader("Content-Type", "application/vnd.android.package-archive");
      return res.download(path.join(DOWNLOADS_DIR, fallbackApk), fallbackApk);
    }
    const payload = await getAndroidVersionPayload();
    if (
      payload?.downloadUrl &&
      !/\/downloads\//i.test(payload.downloadUrl) &&
      /^https?:\/\//i.test(payload.downloadUrl)
    ) {
      return res.redirect(302, payload.downloadUrl);
    }
  } catch {
    // ignore fs errors and render friendly message
  }
  return res
    .status(404)
    .send(
      "<html><body style='font-family:sans-serif;padding:40px;text-align:center'><h2>TrueBill Android APK Not Uploaded Yet</h2><p>The Dokploy /app/downloads volume does not contain an APK yet. Wait for GitHub Actions to publish a build or upload an APK via /api/app-update/upload-apk.</p></body></html>",
    );
};

app.use("/downloads", downloadsStatic);
app.get("/downloads/:filename", downloadsFallbackHandler);
app.use("/api/downloads", downloadsStatic);
app.get("/api/downloads/:filename", downloadsFallbackHandler);

app.get("/api/app-version", async (req, res) => {
  const data = await getAndroidVersionPayload();
  return res.json({
    success: true,
    data,
  });
});

app.use("/api/auth", authRoutes);

app.use("/api/tenants", tenantRoutes);
app.use("/api/business", require("./routes/business.routes"));
app.use("/api/branches", require("./routes/branch.routes"));
app.use("/api/billing", require("./routes/billing.routes"));

// BARCODE: socket namespace /scanner
registerScannerSocket(io, {
  resolveSocketContext: async (user) => {
    const tenant = await Tenant.findById(user.tenantId); // ADAPT: use the same lookup as resolveTenant
    if (!tenant) throw new Error("Tenant not found");
    await ensureTenantConnection(tenant);
    const connection = getReadyTenantConnection(tenant);
    return {
      tenantId: tenant._id,
      connection,
      models: getTenantAccountingModels(connection),
    };
  },
});

// LOGISTICS: socket namespace /logistics
registerLogisticsSocket(io);

app.use("/api/customers", customerRoutes);
app.use("/api/device-tokens", deviceTokenRoutes);
app.use("/api/ledgers", ledgerRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/notification-preferences", notificationPreferenceRoutes);
app.use("/api/menus", menuRoutes);
app.use("/api/app-update", appUpdateRoutes);
app.use("/api/developer/emails", developerEmailRoutes);
app.use("/api/developer/backups", developerBackupRoutes);
app.use("/api/developer/whatsapp", developerWhatsAppRoutes);
app.use("/api/tenant-backup", tenantBackupRoutes);
app.get("/api/backup-status", verifyToken, async (req, res, next) => {
  try {
    const data = await getPublicBackupStatus();
    return res.json({ success: true, data });
  } catch (err) {
    return next(err);
  }
});
app.use("/api/accounting", accountingRoutes);
app.use("/api/products", productRoutes);
app.use("/api/barcodes", barcodeRoutes); // BARCODE: REST routes (this was missing -> 404)
app.use("/api/stock-movements", stockMovementRoutes);
app.use("/api/suppliers", supplierRoutes);
app.use("/api/purchase-bills", purchaseBillRoutes);
app.use("/api/accounting/ledger-groups", ledgerGroupRoutes);
app.use("/api/supplier-payments", supplierPaymentRoutes);
app.use("/api/sales-invoices", salesInvoiceRoutes);
app.use("/api/customer-receipts", customerReceiptRoutes);
app.use("/api/banks", bankRoutes);
app.use("/api/outstanding", outstandingRoutes);
app.use("/api/sales-quotations", salesQuotationRoutes);
app.use("/api/sales-orders", salesOrderRoutes);
app.use("/api/delivery-notes", deliveryNoteRoutes);
app.use("/api/transporters", transporterRoutes);
app.use("/api/sales-returns", salesReturnRoutes);
app.use("/api/tax-configuration", taxConfigurationRoutes);
app.use("/api/gst-summary", gstSummaryRoutes);
app.use("/api/gstr-reports", gstrReportsRoutes);
app.use("/api/bank-reconciliation", bankReconciliationRoutes);
app.use("/api/accounting/reports", trialBalanceRoutes);
app.use("/api/accounting/outstanding", outcustsupRoutes);
app.use("/api/purchase-requisitions", purchaseRequisitionRoutes);
app.use("/api/purchase-rfqs", purchaseRfqRoutes);
app.use("/api/supplier-quotations", supplierQuotationRoutes);
app.use("/api/quotation-comparison", quotationComparisonRoutes);
app.use("/api/purchase-orders", purchaseOrderRoutes);
app.use("/api/goods-receipts", goodsReceiptRoutes);
app.use("/api/purchase-returns", purchaseReturnRoutes);
app.use("/api/product-categories", productCategoryRoutes);
app.use("/api/product-units", productUnitRoutes);
app.use("/api/product-brands", productBrandRoutes);
app.use("/api/hsn-sac-codes", hsnSacCodeRoutes);
app.use("/api/tax-rates", taxRateRoutes);
app.use("/api/stock-adjustments", stockAdjustmentRoutes);
app.use("/api/stock-alerts", stockAlertRoutes);
app.use("/api/stock-valuation", stockValuationRoutes);
app.use("/api/warehouses", warehouseRoutes);
app.use("/api/warehouse-stock", warehouseStockRoutes);
app.use("/api/stock-transfers", stockTransferRoutes);
app.use("/api/expenses", expenseRoutes);
app.use("/api/notes", noteRoutes);
app.use("/api/tds", tdsRoutes);
app.use("/api/audit-trail", auditTrailRoutes);
app.use("/api/profit-loss", plRoutes);
// Public, outside verifyToken. Only the signed token gives access.
// Public, no login. Only the signed token gives access.
app.get("/api/public/document-data/:token", publicDocumentData);
app.get("/public/document-data/:token", publicDocumentData); // alias, in case the print page omits /api
app.use("/api/public/ca-portal", require("./modules/ca-share/publicCaPortal.routes"));

app.use("/api/documents", documentShareRoutes);
app.use("/api/print-templates", printTemplateRoutes);
app.use("/api/messaging-settings", messagingSettingsRoutes);
// Must come BEFORE express.json(): the signature check needs the raw body
app.get("/api/webhooks/whatsapp", webhook.verify);
app.post(
  "/api/webhooks/whatsapp",
  express.raw({ type: "*/*", limit: "2mb" }),
  webhook.receive,
);
app.post(
  "/api/webhooks/razorpay",
  express.raw({ type: "application/json", limit: "2mb" }),
  async (req, res, next) => {
    try {
      const signature = req.headers["x-razorpay-signature"];
      const rawBody = Buffer.isBuffer(req.body) ? req.body : req.rawBody;
      const result = await razorpayGateway.handleRazorpayWebhook({
        rawBody,
        signature,
      });
      return res.status(200).json({ success: true, ...result });
    } catch (err) {
      return next(err);
    }
  },
);
app.use("/api/share", require("./routes/share.routes"));
app.use("/api/ca-share", require("./modules/ca-share/caShare.routes"));
app.use("/api/ai", require("./routes/aiCashflow.routes"));
app.use("/api/global-search", require("./routes/globalSearch.routes"));
app.use("/api/hr", hrRoutes);
app.use("/api/logistics", logisticsRoutes);
app.use("/api/price-lists", require("./modules/price-lists/priceList.routes"));
app.use("/api/budgets", require("./modules/accounting/budgets/budget.routes"));
app.use("/api/cheques", require("./modules/accounting/cheques/cheque.routes"));
app.use("/api/payment-reminders", require("./modules/payment-reminders/paymentReminder.routes"));
app.use("/api/fixed-assets", require("./modules/fixed-assets/fixedAsset.routes"));
app.use("/api/year-closing", require("./modules/accounting/year-closing/yearClosing.routes"));
app.use(express.json({ limit: "5mb" }));
app.use((req, res) =>
  res.status(404).json({
    success: false,
    message: "API route not found",
  }),
);

app.use(errorHandler);

module.exports = app;
// BARCODE: socket.io is attached to this http server, so the entry file must listen on it
module.exports.server = server;
module.exports.io = io;
