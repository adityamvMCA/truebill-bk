"use strict";

const mongoose = require("mongoose");
const MessageLog = require("../../models/MessageLog");
const MonthlyMessagingStatement = require("../../models/MonthlyMessagingStatement");

const IST_OFFSET_MS = 330 * 60 * 1000;

const DEFAULT_RATES_RUPEES = {
  whatsapp: {
    invoice: 0.12,
    reminder: 0.12,
    message: 0.12,
  },
  email: {
    invoice: 0,
    reminder: 0,
    message: 0,
  },
};

const getIstMonthKey = (dateInput = new Date()) => {
  const ist = new Date(new Date(dateInput).getTime() + IST_OFFSET_MS);
  const y = ist.getUTCFullYear();
  const m = String(ist.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
};

const getMonthBoundsIst = (monthKey) => {
  const [yStr, mStr] = String(monthKey || "").split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  if (!y || !m || m < 1 || m > 12) {
    const now = new Date();
    return { periodStart: now, periodEnd: now, label: monthKey };
  }
  const startUtc = Date.UTC(y, m - 1, 1, 0, 0, 0, 0) - IST_OFFSET_MS;
  const endUtc = Date.UTC(y, m, 1, 0, 0, 0, 0) - IST_OFFSET_MS - 1;
  const label = new Date(Date.UTC(y, m - 1, 15)).toLocaleDateString("en-IN", {
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
  return {
    periodStart: new Date(startUtc),
    periodEnd: new Date(endUtc),
    label,
  };
};

const resolveMessageCostPaise = ({ settings, channel = "whatsapp", kind = "invoice", mode = "business" }) => {
  if (mode !== "business") return 0;
  const ch = channel === "email" ? "email" : "whatsapp";
  const k = ["invoice", "reminder", "message"].includes(kind) ? kind : "message";

  const configured = settings?.rates?.[ch]?.[k];
  const rupees =
    configured !== undefined && configured !== null && Number.isFinite(Number(configured))
      ? Number(configured)
      : DEFAULT_RATES_RUPEES[ch][k] ?? 0;

  // If WhatsApp rate wasn't explicitly set to > 0 and tenant uses TrueBill default API, keep default fallback
  const effectiveRupees =
    ch === "whatsapp" && rupees === 0 && (settings?.useDefaultNumber || settings?.provider === "truebill_default") && !settings
      ? DEFAULT_RATES_RUPEES.whatsapp[k]
      : rupees;

  return Math.max(0, Math.round(effectiveRupees * 100));
};

const syncMonthlyMessagingStatements = async (tenantId = null) => {
  const match = {};
  if (tenantId) {
    match.tenantId = new mongoose.Types.ObjectId(String(tenantId));
  }

  const rows = await MessageLog.aggregate([
    { $match: match },
    {
      $addFields: {
        istMonth: {
          $ifNull: [
            "$billingMonth",
            {
              $dateToString: {
                format: "%Y-%m",
                date: "$createdAt",
                timezone: "+05:30",
              },
            },
          ],
        },
        isBilled: { $ne: [{ $ifNull: ["$billedInPaymentId", null] }, null] },
        effectiveCost: {
          $cond: [
            {
              $and: [
                { $ne: ["$status", "failed"] },
                { $eq: ["$mode", "business"] },
                { $gt: [{ $ifNull: ["$costPaise", 0] }, 0] },
              ],
            },
            { $ifNull: ["$costPaise", 0] },
            0,
          ],
        },
      },
    },
    {
      $group: {
        _id: {
          tenantId: "$tenantId",
          month: "$istMonth",
          channel: "$channel",
          kind: "$kind",
          status: "$status",
          mode: "$mode",
          isBilled: "$isBilled",
        },
        count: { $sum: 1 },
        costPaise: { $sum: "$effectiveCost" },
      },
    },
  ]);

  const currentMonthKey = getIstMonthKey(new Date());
  const byTenantMonth = new Map();

  for (const r of rows) {
    const { tenantId: tId, month, channel, kind, status, mode, isBilled } = r._id;
    if (!tId || !month) continue;

    const mapKey = `${tId}:${month}`;
    if (!byTenantMonth.has(mapKey)) {
      const { periodStart, periodEnd, label } = getMonthBoundsIst(month);
      byTenantMonth.set(mapKey, {
        tenantId: tId,
        month,
        label,
        periodStart,
        periodEnd,
        totalSent: 0,
        whatsappCount: 0,
        emailCount: 0,
        failedCount: 0,
        businessCount: 0,
        manualCount: 0,
        totalCostPaise: 0,
        unbilledCostPaise: 0,
        billedCostPaise: 0,
        breakdownMap: new Map(),
      });
    }

    const bucket = byTenantMonth.get(mapKey);
    if (status === "failed") {
      bucket.failedCount += r.count;
      continue;
    }

    bucket.totalSent += r.count;
    if (channel === "whatsapp") bucket.whatsappCount += r.count;
    if (channel === "email") bucket.emailCount += r.count;
    if (mode === "business") bucket.businessCount += r.count;
    else bucket.manualCount += r.count;

    bucket.totalCostPaise += r.costPaise;
    if (isBilled) {
      bucket.billedCostPaise += r.costPaise;
    } else {
      bucket.unbilledCostPaise += r.costPaise;
    }

    const bKey = `${channel}:${kind}`;
    const prevB = bucket.breakdownMap.get(bKey) || {
      channel,
      kind,
      count: 0,
      costPaise: 0,
    };
    prevB.count += r.count;
    prevB.costPaise += r.costPaise;
    bucket.breakdownMap.set(bKey, prevB);
  }

  const bulkOps = [];
  for (const bucket of byTenantMonth.values()) {
    const isCompletedMonth = bucket.month < currentMonthKey;
    const status = !isCompletedMonth
      ? "accruing"
      : bucket.unbilledCostPaise > 0
        ? "ready_for_billing"
        : "paid";

    bulkOps.push({
      updateOne: {
        filter: { tenantId: bucket.tenantId, month: bucket.month },
        update: {
          $set: {
            label: bucket.label,
            periodStart: bucket.periodStart,
            periodEnd: bucket.periodEnd,
            totalSent: bucket.totalSent,
            whatsappCount: bucket.whatsappCount,
            emailCount: bucket.emailCount,
            failedCount: bucket.failedCount,
            businessCount: bucket.businessCount,
            manualCount: bucket.manualCount,
            totalCostPaise: bucket.totalCostPaise,
            unbilledCostPaise: bucket.unbilledCostPaise,
            billedCostPaise: bucket.billedCostPaise,
            breakdown: Array.from(bucket.breakdownMap.values()),
            status,
            ...(isCompletedMonth ? { collectedAt: new Date() } : {}),
            ...(status === "paid" ? { paidAt: new Date() } : {}),
          },
        },
        upsert: true,
      },
    });
  }

  if (bulkOps.length > 0) {
    await MonthlyMessagingStatement.bulkWrite(bulkOps, { ordered: false });
  }

  return { syncedStatements: bulkOps.length, currentMonthKey };
};

const getTenantMessagingBillingSummary = async (tenantId) => {
  await syncMonthlyMessagingStatements(tenantId);

  const currentMonthKey = getIstMonthKey(new Date());
  const { periodStart: currentMonthStart, label: currentMonthLabel } =
    getMonthBoundsIst(currentMonthKey);

  const statements = await MonthlyMessagingStatement.find({
    tenantId: new mongoose.Types.ObjectId(String(tenantId)),
  })
    .sort({ month: -1 })
    .lean();

  let unbilledCompletedPaise = 0;
  let unbilledCompletedMessages = 0;
  let currentMonthPaise = 0;
  let currentMonthMessages = 0;
  const completedMonthsDue = [];

  for (const st of statements) {
    if (st.month < currentMonthKey && st.unbilledCostPaise > 0) {
      unbilledCompletedPaise += st.unbilledCostPaise;
      unbilledCompletedMessages += st.businessCount || st.totalSent || 0;
      completedMonthsDue.push(st.month);
    } else if (st.month === currentMonthKey) {
      currentMonthPaise += st.unbilledCostPaise || 0;
      currentMonthMessages += st.totalSent || 0;
    }
  }

  // Fallback direct count of unbilled logs (handles edge cases before statement cutoff)
  const unbilledAgg = await MessageLog.aggregate([
    {
      $match: {
        tenantId: new mongoose.Types.ObjectId(String(tenantId)),
        mode: "business",
        status: { $ne: "failed" },
        costPaise: { $gt: 0 },
        billedInPaymentId: null,
      },
    },
    {
      $group: {
        _id: {
          isCompleted: { $lt: ["$createdAt", currentMonthStart] },
        },
        count: { $sum: 1 },
        costPaise: { $sum: "$costPaise" },
      },
    },
  ]);

  let directCompletedPaise = 0;
  let directCurrentPaise = 0;
  for (const row of unbilledAgg) {
    if (row._id.isCompleted) directCompletedPaise += row.costPaise;
    else directCurrentPaise += row.costPaise;
  }

  if (unbilledCompletedPaise === 0 && directCompletedPaise > 0) {
    unbilledCompletedPaise = directCompletedPaise;
  }
  if (currentMonthPaise === 0 && directCurrentPaise > 0) {
    currentMonthPaise = directCurrentPaise;
  }

  const totalUnbilledPaise = unbilledCompletedPaise + currentMonthPaise;

  return {
    currentMonthKey,
    currentMonthLabel,
    currentMonthStart,
    unbilledCompletedPaise,
    unbilledCompletedRupees: Number((unbilledCompletedPaise / 100).toFixed(2)),
    unbilledCompletedMessages,
    completedMonthsDue,
    currentMonthPaise,
    currentMonthRupees: Number((currentMonthPaise / 100).toFixed(2)),
    currentMonthMessages,
    totalUnbilledPaise,
    totalUnbilledRupees: Number((totalUnbilledPaise / 100).toFixed(2)),
    monthlyStatements: statements.map((s) => ({
      id: s._id,
      month: s.month,
      label: s.label || s.month,
      totalSent: s.totalSent || 0,
      whatsappCount: s.whatsappCount || 0,
      emailCount: s.emailCount || 0,
      failedCount: s.failedCount || 0,
      businessCount: s.businessCount || 0,
      manualCount: s.manualCount || 0,
      totalCostPaise: s.totalCostPaise || 0,
      totalCostRupees: Number(((s.totalCostPaise || 0) / 100).toFixed(2)),
      unbilledCostPaise: s.unbilledCostPaise || 0,
      unbilledCostRupees: Number(((s.unbilledCostPaise || 0) / 100).toFixed(2)),
      status: s.status,
      breakdown: s.breakdown || [],
    })),
  };
};

const markMessagingLogsBilled = async ({
  tenantId,
  paymentId,
  cutoffDate,
  scope = "completed",
}) => {
  const tid = new mongoose.Types.ObjectId(String(tenantId));
  const currentMonthKey = getIstMonthKey(new Date());
  const { periodStart: currentMonthStart } = getMonthBoundsIst(currentMonthKey);

  const effectiveCutoff =
    scope === "all"
      ? cutoffDate || new Date()
      : cutoffDate && new Date(cutoffDate) < currentMonthStart
        ? new Date(cutoffDate)
        : currentMonthStart;

  const filter = {
    tenantId: tid,
    mode: "business",
    status: { $ne: "failed" },
    costPaise: { $gt: 0 },
    billedInPaymentId: null,
    createdAt: scope === "all" ? { $lte: effectiveCutoff } : { $lt: effectiveCutoff },
  };

  const now = new Date();
  const result = await MessageLog.updateMany(filter, {
    $set: {
      billedInPaymentId: paymentId,
      billedAt: now,
    },
  });

  await syncMonthlyMessagingStatements(tid);

  if (result.modifiedCount > 0) {
    await MonthlyMessagingStatement.updateMany(
      {
        tenantId: tid,
        status: "paid",
        paymentId: null,
        billedCostPaise: { $gt: 0 },
      },
      {
        $set: {
          paymentId,
          paidAt: now,
        },
      },
    );
  }

  return { billedLogsCount: result.modifiedCount || 0 };
};

let schedulerTimer = null;

const startMessagingBillingScheduler = () => {
  if (schedulerTimer) return;

  const runOnce = async () => {
    try {
      const res = await syncMonthlyMessagingStatements(null);
      if (res.syncedStatements > 0) {
        console.log(
          `[MessagingBilling] Synced ${res.syncedStatements} monthly messaging statement(s) (${res.currentMonthKey}).`,
        );
      }
    } catch (err) {
      console.warn("[MessagingBilling] Scheduler warning:", err?.message || err);
    }
  };

  setTimeout(runOnce, 15000);
  schedulerTimer = setInterval(runOnce, 6 * 60 * 60 * 1000);
  console.log("[MessagingBilling] Scheduler initialized (collects monthly sent message costs).");
};

module.exports = {
  DEFAULT_RATES_RUPEES,
  getIstMonthKey,
  getMonthBoundsIst,
  resolveMessageCostPaise,
  syncMonthlyMessagingStatements,
  getTenantMessagingBillingSummary,
  markMessagingLogsBilled,
  startMessagingBillingScheduler,
};
