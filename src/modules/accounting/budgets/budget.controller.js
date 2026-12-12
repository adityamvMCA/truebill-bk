const service = require("./budget.service");

const list = async (req, res, next) => {
  try {
    const data = await service.listBudgets({ tenant: req.tenant, query: req.query });
    return res.json({ success: true, ...data });
  } catch (err) {
    return next(err);
  }
};

const create = async (req, res, next) => {
  try {
    const data = await service.createBudget({
      tenant: req.tenant,
      userId: req.user.userId,
      payload: req.body,
    });
    return res.status(201).json({ success: true, data, message: "Budget created" });
  } catch (err) {
    return next(err);
  }
};

const update = async (req, res, next) => {
  try {
    const data = await service.updateBudget({
      tenant: req.tenant,
      userId: req.user.userId,
      id: req.params.id,
      payload: req.body,
    });
    return res.json({ success: true, data, message: "Budget updated" });
  } catch (err) {
    return next(err);
  }
};

const remove = async (req, res, next) => {
  try {
    await service.deleteBudget({ tenant: req.tenant, id: req.params.id });
    return res.json({ success: true, message: "Budget removed" });
  } catch (err) {
    return next(err);
  }
};

module.exports = { list, create, update, remove };
