const User = require("../models/User");
const Tenant = require("../models/Tenant");
const Menu = require("../models/Menu");
const Branch = require("../models/Branch");
const MessagingSettings = require("../models/MessagingSettings");
const BackupConfig = require("../models/BackupConfig");
const DatabaseBackupLog = require("../models/DatabaseBackupLog");
const LoginOtp = require("../models/LoginOtp");
const NotificationPreference = require("../models/NotificationPreference");
const DeviceToken = require("../models/DeviceToken");
const AppRelease = require("../models/AppRelease");
const AppVersion = require("../models/appVersion.model");
const Notification = require("../models/Notification");
const MessageTemplate = require("../models/MessageTemplate");
const MessageLog = require("../models/MessageLog");
const MonthlyMessagingStatement = require("../models/MonthlyMessagingStatement");
const EmailNotificationLog = require("../models/EmailNotificationLog");
const SubscriptionPayment = require("../models/SubscriptionPayment");
const WhatsAppSession = require("../models/WhatsAppSession");

const CENTRAL_MODELS = [
  User,
  Tenant,
  Menu,
  Branch,
  MessagingSettings,
  BackupConfig,
  DatabaseBackupLog,
  LoginOtp,
  NotificationPreference,
  DeviceToken,
  AppRelease,
  AppVersion,
  Notification,
  MessageTemplate,
  MessageLog,
  MonthlyMessagingStatement,
  EmailNotificationLog,
  SubscriptionPayment,
  WhatsAppSession,
];

/**
 * Explicitly ensures indexes ONLY for central platform models that belong in `truebill`.
 * Tenant accounting / inventory / billing models stay excluded so they are never created in `truebill`.
 */
const ensureCentralIndexes = async () => {
  const results = await Promise.allSettled(
    CENTRAL_MODELS.map((model) => model.createIndexes()),
  );

  results.forEach((result, idx) => {
    if (result.status === "rejected") {
      console.warn(
        `[CentralDB] Index warning for ${CENTRAL_MODELS[idx]?.modelName}:`,
        result.reason?.message || result.reason,
      );
    }
  });
};

module.exports = {
  CENTRAL_MODELS,
  ensureCentralIndexes,
};
