"use strict";

const Tenant = require("../../models/Tenant");
const {
  ensureTenantConnection,
  getReadyTenantConnection,
} = require("../../tenancy/tenantConnectionManager");
const { getTenantAccountingModels } = require("../../tenancy/tenantAccountingModels");
const { sendCaEmail } = require("./caShare.service");

let timer = null;
let running = false;

const getIstMonthInfo = (now = new Date()) => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hour12: false,
  })
    .formatToParts(now)
    .reduce((acc, p) => {
      acc[p.type] = p.value;
      return acc;
    }, {});

  const year = Number(parts.year);
  const month = Number(parts.month); // 1-12
  const day = Number(parts.day);
  const prevDate = new Date(Date.UTC(year, month - 2, 1));
  const prevEnd = new Date(Date.UTC(year, month - 1, 0));

  return {
    day,
    hour: Number(parts.hour === "24" ? 0 : parts.hour),
    prevMonthKey: prevDate.toISOString().slice(0, 7),
    fromDate: prevDate.toISOString().slice(0, 10),
    toDate: prevEnd.toISOString().slice(0, 10),
  };
};

const runCaAutoShareTick = async () => {
  if (running) return;
  running = true;

  try {
    const info = getIstMonthInfo();
    // Dispatch during morning business hours (9 AM - 8 PM IST)
    if (info.hour < 9 || info.hour > 20) return;

    const tenants = await Tenant.find({ isActive: { $ne: false } }).lean();
    for (const tenant of tenants) {
      try {
        await ensureTenantConnection(tenant);
        const conn = getReadyTenantConnection(tenant);
        const { CaProfile } = getTenantAccountingModels(conn);
        if (!CaProfile) continue;

        const dueProfiles = await CaProfile.find({
          tenantId: tenant._id,
          isActive: { $ne: false },
          autoSendEnabled: true,
          autoSendDayOfMonth: { $lte: info.day },
          lastAutoSentMonth: { $ne: info.prevMonthKey },
          email: { $ne: "" },
        }).lean();

        for (const profile of dueProfiles) {
          try {
            await sendCaEmail({
              tenant,
              user: { email: "scheduler" },
              isAuto: true,
              payload: {
                caProfileId: profile._id,
                caName: profile.name,
                caEmail: profile.email,
                fromDate: info.fromDate,
                toDate: info.toDate,
                sections: profile.autoSendSections,
                format: profile.defaultFormat || "ZIP",
                includePortalLink: true,
                expiryDays: 30,
              },
            });

            await CaProfile.updateOne(
              { _id: profile._id },
              { $set: { lastAutoSentMonth: info.prevMonthKey } },
            );
          } catch (err) {
            console.error(
              `[CaAutoShare] Failed for tenant ${tenant.clientCode} / CA ${profile.email}:`,
              err?.message || err,
            );
          }
        }
      } catch {
        // skip unreachable tenant safely
      }
    }
  } finally {
    running = false;
  }
};

const startCaAutoShareScheduler = () => {
  if (timer) return;
  timer = setInterval(runCaAutoShareTick, 60 * 60 * 1000); // check hourly
  timer.unref?.();
};

module.exports = { startCaAutoShareScheduler, runCaAutoShareTick };
