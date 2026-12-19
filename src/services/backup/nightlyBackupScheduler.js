"use strict";

const DatabaseBackupLog = require("../../models/DatabaseBackupLog");
const {
  getIstNowParts,
  resolveBackupConfig,
  runFullBackup,
} = require("./dbBackup.service");

let timer = null;
let ticking = false;

const checkAndRunNightlyBackup = async () => {
  if (ticking) return;
  ticking = true;

  try {
    const cfg = await resolveBackupConfig();
    if (!cfg.enabled) return;
    if (!cfg.accessKeyId || !cfg.secretAccessKey) return;

    const ist = getIstNowParts();
    const targetMinutes = cfg.scheduleHourIST * 60 + cfg.scheduleMinuteIST;
    const currentMinutes = ist.hour * 60 + ist.minute;

    // Trigger inside the configured nightly window (target time or up to 20 mins after)
    if (currentMinutes < targetMinutes || currentMinutes > targetMinutes + 20) {
      return;
    }

    const alreadyRan = await DatabaseBackupLog.exists({
      backupType: "AUTO_NIGHTLY",
      dateKeyIST: ist.dateKeyIST,
      status: { $in: ["SUCCESS", "RUNNING"] },
    });
    if (alreadyRan) return;

    console.log(`[NightlyBackup] Starting scheduled DB backup for ${ist.dateKeyIST}...`);
    const result = await runFullBackup({
      backupType: "AUTO_NIGHTLY",
      triggeredBy: "scheduler",
      dateKeyIST: ist.dateKeyIST,
    });
    console.log(
      `[NightlyBackup] Completed: ${result.fileName} (${result.databasesCount} DBs, ${result.sizeBytes} bytes)`,
    );
  } catch (err) {
    console.error("[NightlyBackup] Scheduled backup failed:", err?.message || err);
  } finally {
    ticking = false;
  }
};

const startNightlyBackupScheduler = () => {
  if (timer) return;
  timer = setInterval(checkAndRunNightlyBackup, 60 * 1000);
  timer.unref?.();
  console.log("[NightlyBackup] Scheduler initialized (checks every 60s in IST).");
};

module.exports = { startNightlyBackupScheduler, checkAndRunNightlyBackup };
