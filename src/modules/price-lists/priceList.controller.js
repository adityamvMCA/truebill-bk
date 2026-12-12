const service = require("./priceList.service");

const list = async (req, res, next) => {
  try {
    const data = await service.listPriceLists({ tenant: req.tenant, query: req.query });
    return res.json({ success: true, data });
  } catch (err) {
    return next(err);
  }
};

const create = async (req, res, next) => {
  try {
    const data = await service.createPriceList({
      tenant: req.tenant,
      userId: req.user.userId,
      payload: req.body,
    });
    return res.status(201).json({ success: true, data, message: "Price list created" });
  } catch (err) {
    return next(err);
  }
};

const update = async (req, res, next) => {
  try {
    const data = await service.updatePriceList({
      tenant: req.tenant,
      userId: req.user.userId,
      id: req.params.id,
      payload: req.body,
    });
    return res.json({ success: true, data, message: "Price list updated" });
  } catch (err) {
    return next(err);
  }
};

const remove = async (req, res, next) => {
  try {
    await service.deletePriceList({ tenant: req.tenant, id: req.params.id });
    return res.json({ success: true, message: "Price list deleted" });
  } catch (err) {
    return next(err);
  }
};

const resolveBulk = async (req, res, next) => {
  try {
    const data = await service.resolveRatesBulk({
      tenant: req.tenant,
      customerId: req.query.customerId,
      priceListName: req.query.priceList,
    });
    return res.json({ success: true, data });
  } catch (err) {
    return next(err);
  }
};

module.exports = { list, create, update, remove, resolveBulk };
