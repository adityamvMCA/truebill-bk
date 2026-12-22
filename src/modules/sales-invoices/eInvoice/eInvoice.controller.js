const service = require("./eInvoice.service");

const exportNicJson = async (req, res, next) => {
  try {
    const result = await service.exportNicJson({
      tenant: req.tenant,
      invoiceNumber: req.validatedParams.invoiceNumber,
    });
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    return next(error);
  }
};

const recordGenerated = async (req, res, next) => {
  try {
    const invoice = await service.recordGenerated({
      tenant: req.tenant,
      userId: req.user.userId,
      invoiceNumber: req.validatedParams.invoiceNumber,
      payload: req.body,
    });
    return res.status(200).json({
      success: true,
      message: "E-Invoice IRN recorded successfully",
      invoice,
    });
  } catch (error) {
    return next(error);
  }
};

const cancelEInvoice = async (req, res, next) => {
  try {
    const invoice = await service.cancelEInvoice({
      tenant: req.tenant,
      userId: req.user.userId,
      invoiceNumber: req.validatedParams.invoiceNumber,
      payload: req.body,
    });
    return res.status(200).json({
      success: true,
      message: "E-Invoice cancelled successfully",
      invoice,
    });
  } catch (error) {
    return next(error);
  }
};

const generateViaGsp = async (req, res, next) => {
  try {
    const invoice = await service.generateViaGsp({
      tenant: req.tenant,
      userId: req.user.userId,
      invoiceNumber: req.validatedParams.invoiceNumber,
    });
    return res.status(200).json({
      success: true,
      message: "E-Invoice IRN generated via GSP successfully",
      invoice,
    });
  } catch (error) {
    return next(error);
  }
};

module.exports = {
  exportNicJson,
  recordGenerated,
  generateViaGsp,
  cancelEInvoice,
};
