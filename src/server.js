require("dotenv").config();

const app = require("./app");

const connectDB = require("./config/db");

const {
  ensureCentralIndexes,
} = require("./config/ensureCentralIndexes");

const {
  initializeFirebaseAdminSafe,
} = require("./config/firebaseAdmin");

const {
  startSubscriptionEmailScheduler,
} = require("./services/email/subscriptionEmailScheduler");

const {
  startDailyEveningStatsScheduler,
} = require("./services/dailyEveningStatsScheduler");

const {
  startNightlyBackupScheduler,
} = require("./services/backup/nightlyBackupScheduler");

const {
  startCaAutoShareScheduler,
} = require("./modules/ca-share/caAutoShareScheduler");

const {
  startRecurringInvoiceScheduler,
} = require("./modules/sales-invoices/recurring/recurringInvoiceScheduler");

const {
  startPaymentReminderScheduler,
} = require("./modules/payment-reminders/paymentReminderScheduler");

const {
  startMessagingBillingScheduler,
} = require("./services/messaging/messagingBilling.service");

const {
  warmAllExternalTenantConnections,
} = require("./tenancy/tenantConnectionManager");

const {
  syncAllExternalClustersRegistry,
} = require("./tenancy/externalClusterSync");

const PORT = process.env.PORT || 5001;

(async () => {
  try {
    await connectDB();

    if (process.env.TENANT_DATABASES_ENABLED === "true") {
      await ensureCentralIndexes();
    }

    await warmAllExternalTenantConnections().catch((err) =>
      console.warn("[TenantExternalDB] Startup warm-up warning:", err?.message || err),
    );

    syncAllExternalClustersRegistry().catch((err) =>
      console.warn("[ExternalClusterSync] Startup sync warning:", err?.message || err),
    );

    initializeFirebaseAdminSafe();

    startSubscriptionEmailScheduler(12);

    startDailyEveningStatsScheduler();

    startNightlyBackupScheduler();

    startCaAutoShareScheduler();

    startRecurringInvoiceScheduler();

    startPaymentReminderScheduler();

    startMessagingBillingScheduler();

    app.listen(PORT, () => {
      console.log(
        `TrustIQ ERP API running on port ${PORT}`,
      );
    });
  } catch (error) {
    console.error(
      "Server startup failed:",
      error.message,
    );

    process.exit(1);
  }
})();