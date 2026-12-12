const service = require("./fixedAsset.service");

const list = async (req, res, next) => {
  try {
    const data = await service.listAssets({ tenant: req.tenant, query: req.query });
    return res.json({ success: true, ...data });
  } catch (err) {
    return next(err);
  }
};

const create = async (req, res, next) => {
  try {
    const data = await service.createAsset({
      tenant: req.tenant,
      userId: req.user.userId,
      payload: req.body,
    });
    return res.status(201).json({ success: true, data, message: "Fixed asset registered" });
  } catch (err) {
    return next(err);
  }
};

const runDep = async (req, res, next) => {
  try {
    const data = await service.runDepreciation({
      tenant: req.tenant,
      userId: req.user.userId,
      payload: req.body,
    });
    return res.json({
      success: true,
      data,
      message: `Posted ${data.journalNumber} for ${data.assetsDepreciated} asset(s)`,
    });
  } catch (err) {
    return next(err);
  }
};

const dispose = async (req, res, next) => {
  try {
    const data = await service.disposeAsset({
      tenant: req.tenant,
      userId: req.user.userId,
      id: req.params.id,
      payload: req.body,
    });
    return res.json({ success: true, data, message: "Asset marked as disposed" });
  } catch (err) {
    return next(err);
  }
};

module.exports = { list, create, runDep, dispose };
