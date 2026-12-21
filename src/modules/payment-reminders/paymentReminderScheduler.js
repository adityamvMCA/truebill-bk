"use strict";

const Tenant = require("../../models/Tenant");
const {
  ensureTenantConnection,
  getReadyTenantConnection,
} = require("../../tenancy/tenantConnectionManager");
const { getTenantAccountingModels } = require("../../tenancy/tenantAccountingModels");
const paymentReminderService = require("./paymentReminder.service");

let timer = null;
let bootTimer = null;
let running = false;

const getIstHour = (now = new Date()) => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const hourStr = parts.find((p) => p.type === "hour")?.value || "0";
  const hour = Number(hourStr);
  return hour === 24 ? 0 : hour;
};

/**
 * Automatically dispatches overdue payment milestone reminders (WhatsApp / Email)
 * during business hours (9 AM - 8 PM IST) for tenants with autoEnabled = true.
 */
const runPaymentReminderTick = async () => {
  if (running) return;
  running = true;

  try {
    const hour = getIstHour();
    if (hour < 9 || hour > 20) return;

    const tenants = await Tenant.find({ isActive: { $ne: false } }).lean();
    let totalSent = 0;

    for (const tenant of tenants) {
      try {
        await ensureTenantConnection(tenant);
        const conn = getReadyTenantConnection(tenant);
        const { PaymentReminderConfig } = getTenantAccountingModels(conn);
        if (!PaymentReminderConfig) continue;

        const config = await PaymentReminderConfig.findOne({ tenantId: tenant._id }).lean();
        if (!config?.autoEnabled) continue;

        const result = await paymentReminderService.runAutoReminders({
          tenant,
          userId: config.updatedBy || null,
          forceAll: false,
        });
        totalSent += Number(result?.sent) || 0;
      } catch (err) {
        console.error(
          `[PaymentReminderScheduler] Failed for tenant ${tenant.clientCode}:`,
          err?.message || err,
        );
      }
    }

    if (totalSent > 0) {
      console.log(`[PaymentReminderScheduler] Dispatched ${totalSent} automatic reminder(s).`);
    }
  } finally {
    running = false;
  }
};

const startPaymentReminderScheduler = () => {
  if (timer) return;
  bootTimer = setTimeout(() => {
    runPaymentReminderTick().catch(() => {});
  }, 40 * 1000);
  bootTimer.unref?.();

  timer = setInterval(() => {
    runPaymentReminderTick().catch(() => {});
  }, 60 * 60 * 1000);
  timer.unref?.();
  console.log("[PaymentReminderScheduler] Initialized (checks hourly 9 AM - 8 PM IST).");
};

module.exports = { startPaymentReminderScheduler, runPaymentReminderTick };
