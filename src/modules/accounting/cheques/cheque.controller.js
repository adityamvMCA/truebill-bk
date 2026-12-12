const service = require("./cheque.service");

const list = async (req, res, next) => {
  try {
    const data = await service.listCheques({ tenant: req.tenant, query: req.query });
    return res.json({ success: true, ...data });
  } catch (err) {
    return next(err);
  }
};

const create = async (req, res, next) => {
  try {
    const data = await service.createCheque({
      tenant: req.tenant,
      userId: req.user.userId,
      payload: req.body,
    });
    return res.status(201).json({ success: true, data, message: "Cheque recorded" });
  } catch (err) {
    return next(err);
  }
};

const deposit = async (req, res, next) => {
  try {
    const data = await service.depositCheque({
      tenant: req.tenant,
      userId: req.user.userId,
      id: req.params.id,
      payload: req.body,
    });
    return res.json({ success: true, data, message: "Cheque marked as deposited" });
  } catch (err) {
    return next(err);
  }
};

const clear = async (req, res, next) => {
  try {
    const data = await service.clearCheque({
      tenant: req.tenant,
      userId: req.user.userId,
      id: req.params.id,
      payload: req.body,
    });
    return res.json({ success: true, data, message: "Cheque cleared & Journal Voucher posted" });
  } catch (err) {
    return next(err);
  }
};

const bounce = async (req, res, next) => {
  try {
    const data = await service.bounceCheque({
      tenant: req.tenant,
      userId: req.user.userId,
      id: req.params.id,
      payload: req.body,
    });
    return res.json({ success: true, data, message: "Cheque marked as bounced" });
  } catch (err) {
    return next(err);
  }
};

const cancel = async (req, res, next) => {
  try {
    const data = await service.cancelCheque({
      tenant: req.tenant,
      userId: req.user.userId,
      id: req.params.id,
    });
    return res.json({ success: true, data, message: "Cheque cancelled" });
  } catch (err) {
    return next(err);
  }
};

module.exports = { list, create, deposit, clear, bounce, cancel };
