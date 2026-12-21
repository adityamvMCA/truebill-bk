"use strict";

const Tenant = require("../../../models/Tenant");
const {
  ensureTenantConnection,
  getReadyTenantConnection,
} = require("../../../tenancy/tenantConnectionManager");
const { getTenantAccountingModels } = require("../../../tenancy/tenantAccountingModels");
const recurringInvoiceService = require("./recurringInvoice.service");

let timer = null;
let bootTimer = null;
let running = false;

/**
 * Generates invoices automatically for all active recurring billing profiles
 * whose nextRunDate is due today or earlier.
 */
const runRecurringInvoicesTick = async () => {
  if (running) return;
  running = true;

  try {
    const nowEnd = new Date();
    nowEnd.setUTCHours(23, 59, 59, 999);

    const tenants = await Tenant.find({ isActive: { $ne: false } }).lean();
    let generatedTotal = 0;

    for (const tenant of tenants) {
      try {
        await ensureTenantConnection(tenant);
        const conn = getReadyTenantConnection(tenant);
        const { RecurringInvoice, User } = getTenantAccountingModels(conn);
        if (!RecurringInvoice) continue;

        const dueProfiles = await RecurringInvoice.find({
          tenantId: tenant._id,
          isDeleted: false,
          status: "ACTIVE",
          nextRunDate: { $lte: nowEnd },
        })
          .select("_id profileName createdBy")
          .lean();

        if (!dueProfiles.length) continue;

        let fallbackUserId = null;
        if (User) {
          const fallbackUser = await User.findOne({ tenantId: tenant._id, isActive: { $ne: false } })
            .select("_id")
            .lean();
          fallbackUserId = fallbackUser?._id || null;
        }

        for (const prof of dueProfiles) {
          try {
            await recurringInvoiceService.generateInvoiceFromProfile({
              tenant,
              userId: prof.createdBy || fallbackUserId,
              ipAddress: "scheduler",
              profileId: prof._id,
            });
            generatedTotal += 1;
          } catch (err) {
            console.error(
              `[RecurringInvoiceScheduler] Failed for ${tenant.clientCode} / ${prof.profileName}:`,
              err?.message || err,
            );
          }
        }
      } catch {
        // skip unreachable tenant safely
      }
    }

    if (generatedTotal > 0) {
      console.log(`[RecurringInvoiceScheduler] Auto-generated ${generatedTotal} recurring invoice(s).`);
    }
  } finally {
    running = false;
  }
};

const startRecurringInvoiceScheduler = () => {
  if (timer) return;
  bootTimer = setTimeout(() => {
    runRecurringInvoicesTick().catch(() => {});
  }, 25 * 1000);
  bootTimer.unref?.();

  timer = setInterval(() => {
    runRecurringInvoicesTick().catch(() => {});
  }, 15 * 60 * 1000);
  timer.unref?.();
  console.log("[RecurringInvoiceScheduler] Initialized (checks every 15m).");
};

module.exports = { startRecurringInvoiceScheduler, runRecurringInvoicesTick };
