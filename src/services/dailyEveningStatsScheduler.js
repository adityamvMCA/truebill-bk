"use strict";

const Tenant = require("../models/Tenant");
const NotificationService = require("./notificationService");
const NOTIFICATION_MESSAGES = require("../config/notificationMessages");
const {
  ensureTenantConnection,
  getReadyTenantConnection,
} = require("../tenancy/tenantConnectionManager");
const {
  getTenantAccountingModels,
} = require("../tenancy/tenantAccountingModels");

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Computes exact UTC date boundaries for IST (Asia/Kolkata, UTC+05:30),
 * independent of the host server's local timezone.
 */
function getISTDateRanges(now = new Date()) {
  const istParts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);

  const part = (type) => istParts.find((p) => p.type === type)?.value || "0";
  const year = Number(part("year"));
  const month = Number(part("month"));
  const day = Number(part("day"));
  let istHour = Number(part("hour"));
  if (istHour === 24) istHour = 0;
  const istMinute = Number(part("minute"));

  const todayMidnightUtcMs = Date.UTC(year, month - 1, day, 0, 0, 0, 0) - IST_OFFSET_MS;
  const todayStart = new Date(todayMidnightUtcMs);
  const todayEnd = new Date(todayMidnightUtcMs + DAY_MS - 1);

  const yesterdayStart = new Date(todayMidnightUtcMs - DAY_MS);
  const yesterdayEnd = new Date(todayMidnightUtcMs - 1);

  // Previous 7 full IST days prior to yesterday
  const lastWeekStart = new Date(todayMidnightUtcMs - 8 * DAY_MS);
  const lastWeekEnd = new Date(yesterdayStart.getTime() - 1);

  const dateKey = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

  return {
    todayStart,
    todayEnd,
    yesterdayStart,
    yesterdayEnd,
    lastWeekStart,
    lastWeekEnd,
    dateKey,
    istHour,
    istMinute,
  };
}

function formatInr(amount) {
  return Math.round(Number(amount) || 0).toLocaleString("en-IN");
}

async function getTenantModelsSafe(tenant) {
  await ensureTenantConnection(tenant);
  const connection = getReadyTenantConnection(tenant);
  return getTenantAccountingModels(connection);
}

/**
 * Process Low Stock Alerts for all or a specific tenant using each tenant's database.
 */
async function processLowStockAlerts({ targetTenantId } = {}) {
  const tenantFilter = targetTenantId
    ? { _id: targetTenantId, isActive: { $ne: false }, status: { $in: ["active", "trial"] } }
    : { isActive: { $ne: false }, status: { $in: ["active", "trial"] } };

  const tenants = await Tenant.find(tenantFilter)
    .select("_id businessName clientCode storageMode databaseName externalMongoHost provisioningStatus databaseTarget +externalMongoUriEncrypted")
    .lean();
  const results = [];

  for (const tenant of tenants) {
    try {
      const models = await getTenantModelsSafe(tenant);
      if (!models?.Product) continue;

      const lowStockItems = await models.Product.find({
        tenantId: tenant._id,
        type: "GOODS",
        trackInventory: true,
        status: "ACTIVE",
        isDeleted: { $ne: true },
        $or: [
          {
            $expr: { $lte: ["$currentStock", "$reorderLevel"] },
            reorderLevel: { $gt: 0 },
          },
          {
            currentStock: { $lte: 5 },
          },
        ],
      })
        .select("name productCode currentStock reorderLevel unit")
        .limit(10)
        .lean();

      if (!lowStockItems.length) {
        continue;
      }

      const title = NOTIFICATION_MESSAGES.LOW_STOCK.MULTIPLE.title;
      let message = "";

      if (lowStockItems.length === 1) {
        const item = lowStockItems[0];
        message = NOTIFICATION_MESSAGES.LOW_STOCK.SINGLE.getMessage({
          productName: item.name,
          currentStock: item.currentStock || 0,
          unit: item.unit || "units",
          reorderLevel: item.reorderLevel || 5,
        });
      } else {
        const sampleNames = lowStockItems
          .slice(0, 3)
          .map((p) => `${p.name} (${p.currentStock || 0} ${p.unit || "pcs"})`)
          .join(", ");

        message = NOTIFICATION_MESSAGES.LOW_STOCK.MULTIPLE.getMessage({
          count: lowStockItems.length,
          sampleNames,
        });
      }

      const notif = await NotificationService.createForTenant({
        tenantId: tenant._id,
        type: "LOW_STOCK",
        title,
        message,
        icon: "boxes",
        priority: "HIGH",
        route: "/products",
        data: {
          lowStockCount: lowStockItems.length,
          itemCodes: lowStockItems.map((p) => p.productCode),
        },
      });

      results.push({
        tenantId: tenant._id,
        lowStockCount: lowStockItems.length,
        notificationId: notif?.notifications?.[0]?._id,
      });
    } catch (err) {
      console.error(`[LowStock] Error checking tenant ${tenant._id}:`, err.message);
    }
  }

  return results;
}

/**
 * Process Morning 12:00 AM IST Greeting + Last Week Sales Comparison.
 */
async function processMorningSalesGreeting({ targetTenantId } = {}) {
  const { yesterdayStart, yesterdayEnd, lastWeekStart, lastWeekEnd, dateKey } =
    getISTDateRanges();

  const tenantFilter = targetTenantId
    ? { _id: targetTenantId, isActive: { $ne: false }, status: { $in: ["active", "trial"] } }
    : { isActive: { $ne: false }, status: { $in: ["active", "trial"] } };

  const tenants = await Tenant.find(tenantFilter)
    .select("_id businessName clientCode storageMode databaseName externalMongoHost provisioningStatus databaseTarget +externalMongoUriEncrypted")
    .lean();

  const summary = {
    date: dateKey,
    processedTenants: 0,
    dispatchedNotifications: 0,
    details: [],
  };

  for (const tenant of tenants) {
    try {
      summary.processedTenants += 1;
      const models = await getTenantModelsSafe(tenant);
      if (!models?.SalesInvoice) continue;

      const [yesterdayInvoices, yesterdayOrders, lastWeekInvoices] = await Promise.all([
        models.SalesInvoice.find({
          tenantId: tenant._id,
          invoiceDate: { $gte: yesterdayStart, $lte: yesterdayEnd },
          isDeleted: { $ne: true },
          status: { $ne: "CANCELLED" },
        })
          .select("totalAmountPaise")
          .lean(),

        models.SalesOrder
          ? models.SalesOrder.find({
              tenantId: tenant._id,
              orderDate: { $gte: yesterdayStart, $lte: yesterdayEnd },
              isDeleted: { $ne: true },
              status: { $ne: "CANCELLED" },
            })
              .select("totalAmountPaise")
              .lean()
          : Promise.resolve([]),

        models.SalesInvoice.find({
          tenantId: tenant._id,
          invoiceDate: { $gte: lastWeekStart, $lte: lastWeekEnd },
          isDeleted: { $ne: true },
          status: { $ne: "CANCELLED" },
        })
          .select("totalAmountPaise")
          .lean(),
      ]);

      const yInvPaise = yesterdayInvoices.reduce(
        (sum, inv) => sum + (Number(inv.totalAmountPaise) || 0),
        0,
      );
      const yOrdPaise = yesterdayOrders.reduce(
        (sum, ord) => sum + (Number(ord.totalAmountPaise) || 0),
        0,
      );
      const lastWeekPaise = lastWeekInvoices.reduce(
        (sum, inv) => sum + (Number(inv.totalAmountPaise) || 0),
        0,
      );

      const sales = Math.round((yInvPaise || yOrdPaise) / 100);
      const orderCount = yesterdayInvoices.length || yesterdayOrders.length;
      const lastWeekTotal = Math.round(lastWeekPaise / 100);
      const lastWeekAvg = lastWeekTotal > 0 ? Math.round(lastWeekTotal / 7) : 0;

      const salesFormatted = formatInr(sales);
      const lastWeekAvgFormatted = formatInr(lastWeekAvg);

      let config;
      let message;

      if (lastWeekAvg > 0 && sales >= lastWeekAvg) {
        config = NOTIFICATION_MESSAGES.MORNING_GREETING.HIGH;
        const growthPercent = Math.round(((sales - lastWeekAvg) / lastWeekAvg) * 100);
        message = config.getMessage({
          businessName: tenant.businessName,
          salesFormatted,
          orderCount,
          lastWeekAvgFormatted,
          growthPercent,
        });
      } else if (lastWeekAvg > 0 && sales < lastWeekAvg) {
        config = NOTIFICATION_MESSAGES.MORNING_GREETING.LOW;
        message = config.getMessage({
          businessName: tenant.businessName,
          salesFormatted,
          orderCount,
          lastWeekAvgFormatted,
        });
      } else {
        config = NOTIFICATION_MESSAGES.MORNING_GREETING.BASELINE;
        message = config.getMessage({
          businessName: tenant.businessName,
          salesFormatted,
          orderCount,
        });
      }

      await NotificationService.createForTenant({
        tenantId: tenant._id,
        type: "DAILY_STATS",
        title: config.title,
        message,
        icon: config.icon,
        priority: config.priority,
        route: config.route,
        data: {
          schedule: "MORNING_12AM",
          sales,
          lastWeekAvg,
          lastWeekTotal,
          orderCount,
          date: dateKey,
        },
      });

      summary.dispatchedNotifications += 1;
      summary.details.push({
        tenantId: tenant._id,
        businessName: tenant.businessName,
        sales,
        lastWeekAvg,
        orderCount,
        title: config.title,
        message,
      });
    } catch (err) {
      console.error(`[MorningGreeting] Error for tenant ${tenant._id}:`, err.message);
    }
  }

  return summary;
}

/**
 * Process Daily Evening 6:00 PM Stats for all or a specific tenant using each tenant's database.
 */
async function processDailyEveningStats({ targetTenantId } = {}) {
  const { todayStart, todayEnd, yesterdayStart, yesterdayEnd, dateKey } =
    getISTDateRanges();

  const tenantFilter = targetTenantId
    ? { _id: targetTenantId, isActive: { $ne: false }, status: { $in: ["active", "trial"] } }
    : { isActive: { $ne: false }, status: { $in: ["active", "trial"] } };

  const tenants = await Tenant.find(tenantFilter)
    .select("_id businessName clientCode storageMode databaseName externalMongoHost provisioningStatus databaseTarget +externalMongoUriEncrypted")
    .lean();
  const summary = {
    date: dateKey,
    processedTenants: 0,
    dispatchedNotifications: 0,
    details: [],
  };

  for (const tenant of tenants) {
    try {
      summary.processedTenants += 1;
      const models = await getTenantModelsSafe(tenant);
      if (!models?.SalesInvoice) continue;

      const [todayInvoices, yesterdayInvoices, todayOrders] = await Promise.all([
        models.SalesInvoice.find({
          tenantId: tenant._id,
          invoiceDate: { $gte: todayStart, $lte: todayEnd },
          isDeleted: { $ne: true },
          status: { $ne: "CANCELLED" },
        })
          .select("totalAmountPaise")
          .lean(),

        models.SalesInvoice.find({
          tenantId: tenant._id,
          invoiceDate: { $gte: yesterdayStart, $lte: yesterdayEnd },
          isDeleted: { $ne: true },
          status: { $ne: "CANCELLED" },
        })
          .select("totalAmountPaise")
          .lean(),

        models.SalesOrder
          ? models.SalesOrder.find({
              tenantId: tenant._id,
              orderDate: { $gte: todayStart, $lte: todayEnd },
              isDeleted: { $ne: true },
              status: { $ne: "CANCELLED" },
            })
              .select("totalAmountPaise")
              .lean()
          : Promise.resolve([]),
      ]);

      const todayInvoicePaise = todayInvoices.reduce(
        (sum, inv) => sum + (Number(inv.totalAmountPaise) || 0),
        0,
      );
      const yesterdayInvoicePaise = yesterdayInvoices.reduce(
        (sum, inv) => sum + (Number(inv.totalAmountPaise) || 0),
        0,
      );
      const todayOrderPaise = todayOrders.reduce(
        (sum, ord) => sum + (Number(ord.totalAmountPaise) || 0),
        0,
      );

      const todaySales = Math.round((todayInvoicePaise || todayOrderPaise) / 100);
      const yesterdaySales = Math.round(yesterdayInvoicePaise / 100);
      const orderCount = todayInvoices.length || todayOrders.length;

      const todaySalesFormatted = formatInr(todaySales);
      const yesterdaySalesFormatted = formatInr(yesterdaySales);

      let config;
      let title;
      let message;

      if (todaySales > 0 && yesterdaySales > 0 && todaySales < yesterdaySales) {
        config = NOTIFICATION_MESSAGES.DAILY_STATS.DECREASED;
        title = config.title;
        message = config.getMessage({
          todaySalesFormatted,
          orderCount,
          yesterdaySalesFormatted,
          differenceFormatted: formatInr(yesterdaySales - todaySales),
        });
      } else if (todaySales > 0 && yesterdaySales > 0 && todaySales >= yesterdaySales) {
        config = NOTIFICATION_MESSAGES.DAILY_STATS.INCREASED;
        title = config.title;
        const growthPercent = Math.round(
          ((todaySales - yesterdaySales) / yesterdaySales) * 100,
        );
        message = config.getMessage({
          todaySalesFormatted,
          orderCount,
          yesterdaySalesFormatted,
          growthPercent,
        });
      } else if (todaySales > 0) {
        config = NOTIFICATION_MESSAGES.DAILY_STATS.STEADY;
        title = config.title;
        message = config.getMessage({
          todaySalesFormatted,
          orderCount,
        });
      } else {
        config = NOTIFICATION_MESSAGES.DAILY_STATS.NO_SALES;
        title = config.title;
        message = config.getMessage({ yesterdaySalesFormatted });
      }

      await NotificationService.createForTenant({
        tenantId: tenant._id,
        type: "DAILY_STATS",
        title,
        message,
        icon: config.icon,
        priority: config.priority,
        route: config.route,
        data: {
          schedule: "EVENING_6PM",
          todaySales,
          yesterdaySales,
          orderCount,
          date: dateKey,
        },
      });

      summary.dispatchedNotifications += 1;
      summary.details.push({
        tenantId: tenant._id,
        businessName: tenant.businessName,
        todaySales,
        yesterdaySales,
        orderCount,
        title,
        message,
      });
    } catch (err) {
      console.error(`[DailyEveningStats] Error for tenant ${tenant._id}:`, err.message);
    }
  }

  try {
    await processLowStockAlerts({ targetTenantId });
  } catch (err) {
    console.error("[DailyEveningStats] Low stock sub-check error:", err.message);
  }

  return summary;
}

let dailyStatsInterval = null;
let lastEveningDateKey = null;
let lastMorningDateKey = null;

/**
 * Initializes the recurring timer checking for 12:00 AM IST morning greeting
 * and 6:00 PM (18:00) IST daily evening summary.
 */
function startDailyEveningStatsScheduler() {
  if (dailyStatsInterval) return;

  console.log(
    "[DailyStatsScheduler] Initialized. Monitoring for 12:00 AM IST morning greeting & 6:00 PM IST daily summary.",
  );

  dailyStatsInterval = setInterval(async () => {
    try {
      const { istHour, istMinute, dateKey } = getISTDateRanges();

      // 12:00 AM (00:00) IST once per day
      if (istHour === 0 && istMinute === 0 && lastMorningDateKey !== dateKey) {
        lastMorningDateKey = dateKey;
        console.log(`[DailyStatsScheduler] 12:00 AM IST triggered for ${dateKey}...`);
        const morningRes = await processMorningSalesGreeting();
        console.log("[DailyStatsScheduler] Completed 12:00 AM morning greeting:", morningRes);
      }

      // 6:00 PM (18:00) IST once per day
      if (istHour === 18 && istMinute === 0 && lastEveningDateKey !== dateKey) {
        lastEveningDateKey = dateKey;
        console.log(`[DailyStatsScheduler] 6:00 PM IST triggered for ${dateKey}...`);
        const eveningRes = await processDailyEveningStats();
        console.log("[DailyStatsScheduler] Completed 6:00 PM evening stats:", eveningRes);
      }
    } catch (err) {
      console.error("[DailyStatsScheduler] Interval check error:", err.message);
    }
  }, 30000);
}

module.exports = {
  processDailyEveningStats,
  processMorningSalesGreeting,
  processLowStockAlerts,
  startDailyEveningStatsScheduler,
};
