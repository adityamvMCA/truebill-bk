const service = require("./yearClosing.service");

const preview = async (req, res, next) => {
  try {
    const data = await service.getStatusAndPreview({ tenant: req.tenant, query: req.query });
    return res.json({ success: true, ...data });
  } catch (err) {
    return next(err);
  }
};

const closeYear = async (req, res, next) => {
  try {
    const data = await service.closeFinancialYear({
      tenant: req.tenant,
      userId: req.user.userId,
      payload: req.body,
    });
    return res.status(201).json({
      success: true,
      data,
      message: `Financial year ${data.fiscalYear} closed cleanly`,
    });
  } catch (err) {
    return next(err);
  }
};

const downloadTallyXml = async (req, res, next) => {
  try {
    const xml = await service.exportTallyXml({
      tenant: req.tenant,
      fromDate: req.query.fromDate,
      toDate: req.query.toDate,
    });
    res.setHeader("Content-Type", "application/xml; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="TrueBill-Tally-Export.xml"`);
    return res.send(xml);
  } catch (err) {
    return next(err);
  }
};

const caPack = async (req, res, next) => {
  try {
    const data = await service.exportCaAuditPack({
      tenant: req.tenant,
      fromDate: req.query.fromDate,
      toDate: req.query.toDate,
    });
    return res.json({ success: true, data });
  } catch (err) {
    return next(err);
  }
};

module.exports = { preview, closeYear, downloadTallyXml, caPack };
