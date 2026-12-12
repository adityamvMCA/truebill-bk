const service = require("./recurringInvoice.service");

const listProfiles = async (req, res, next) => {
  try {
    const result = await service.listProfiles({
      tenant: req.tenant,
      status: req.query.status,
    });
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    return next(error);
  }
};

const createProfile = async (req, res, next) => {
  try {
    const profile = await service.createProfile({
      tenant: req.tenant,
      userId: req.user.userId,
      payload: req.body,
    });
    return res.status(201).json({
      success: true,
      message: "Recurring invoice schedule created",
      profile,
    });
  } catch (error) {
    return next(error);
  }
};

const updateStatus = async (req, res, next) => {
  try {
    const profile = await service.updateStatus({
      tenant: req.tenant,
      profileId: req.params.id,
      status: req.body?.status,
    });
    return res.status(200).json({ success: true, profile });
  } catch (error) {
    return next(error);
  }
};

const deleteProfile = async (req, res, next) => {
  try {
    await service.deleteProfile({ tenant: req.tenant, profileId: req.params.id });
    return res.status(200).json({ success: true, message: "Recurring schedule removed" });
  } catch (error) {
    return next(error);
  }
};

const generateNow = async (req, res, next) => {
  try {
    const result = await service.generateInvoiceFromProfile({
      tenant: req.tenant,
      userId: req.user.userId,
      ipAddress: req.ip,
      profileId: req.params.id,
    });
    return res.status(201).json({
      success: true,
      message: `Generated ${result.invoice.invoiceNumber}`,
      ...result,
    });
  } catch (error) {
    return next(error);
  }
};

const runDue = async (req, res, next) => {
  try {
    const result = await service.runDueProfiles({
      tenant: req.tenant,
      userId: req.user.userId,
      ipAddress: req.ip,
    });
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    return next(error);
  }
};

module.exports = {
  listProfiles,
  createProfile,
  updateStatus,
  deleteProfile,
  generateNow,
  runDue,
};
