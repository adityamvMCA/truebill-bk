const service = require("./paymentReminder.service");
const razorpayGateway = require("./razorpayGateway.service");

const dashboard = async (req, res, next) => {
  try {
    const data = await service.getOverdueDashboard({ tenant: req.tenant });
    return res.json({ success: true, ...data });
  } catch (err) {
    return next(err);
  }
};

const updateConfig = async (req, res, next) => {
  try {
    const config = await service.saveConfig({
      tenant: req.tenant,
      userId: req.user.userId,
      payload: req.body,
    });
    return res.json({ success: true, config, message: "Reminder settings saved" });
  } catch (err) {
    return next(err);
  }
};

const sendOne = async (req, res, next) => {
  try {
    const log = await service.sendSingleReminder({
      tenant: req.tenant,
      userId: req.user.userId,
      invoiceId: req.params.invoiceId,
      channel: req.body?.channel || "EMAIL",
      customMessage: req.body?.customMessage || "",
    });
    return res.json({
      success: log.status === "SENT",
      log,
      message:
        log.status === "SENT"
          ? `${log.channel} reminder sent to ${log.recipient}`
          : log.errorMessage || `Reminder ${log.status.toLowerCase()}`,
    });
  } catch (err) {
    return next(err);
  }
};

const runAll = async (req, res, next) => {
  try {
    const result = await service.runAutoReminders({
      tenant: req.tenant,
      userId: req.user.userId,
      forceAll: Boolean(req.body?.forceAll),
    });
    return res.json({
      success: true,
      ...result,
      message: `Checked ${result.checked} overdue invoice(s): ${result.sent} sent, ${result.skipped} skipped, ${result.failed} failed`,
    });
  } catch (err) {
    return next(err);
  }
};

const createPayLink = async (req, res, next) => {
  try {
    const result = await razorpayGateway.createInvoicePaymentLink({
      tenant: req.tenant,
      invoiceId: req.params.invoiceId,
    });
    return res.json({
      success: true,
      ...result,
      message: `Razorpay payment link generated: ${result.paymentLink.shortUrl}`,
    });
  } catch (err) {
    return next(err);
  }
};

const syncPayLink = async (req, res, next) => {
  try {
    const result = await razorpayGateway.syncPaymentLinkStatus({
      tenant: req.tenant,
      userId: req.user.userId,
      invoiceId: req.params.invoiceId,
    });
    return res.json({
      success: true,
      ...result,
      message: result.receipt
        ? `Payment received! Auto-created receipt ${result.receipt.receiptNumber}`
        : `Payment link status: ${result.invoice?.paymentLink?.status || "PENDING"}`,
    });
  } catch (err) {
    return next(err);
  }
};

module.exports = { dashboard, updateConfig, sendOne, runAll, createPayLink, syncPayLink };
