const createError = (message, statusCode = 400) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
};

const resolveTaxRate = async ({
  models,
  tenantId,
  value,
  session,
  userId = null,
  existingRate = null,
  preserveExisting = false,
}) => {
  const rate = Number(value);

  if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
    throw createError("A valid tax rate (0–100) is required");
  }

  if (preserveExisting && rate === Number(existingRate)) {
    return existingRate;
  }

  const { TaxRate, Product } = models;

  if (!TaxRate || TaxRate.db !== Product.db) {
    throw createError(
      "TaxRate is not registered on the product tenant connection",
      500,
    );
  }

  if (!session || !session.inTransaction()) {
    throw createError(
      "Tax rate assignment requires an active transaction",
      500,
    );
  }

  const existingAny = await TaxRate.findOne({
    tenantId,
    taxType: "GST",
    rate,
  })
    .session(session)
    .lean();

  if (!existingAny) {
    const label = `GST ${rate}%`;
    const [created] = await TaxRate.create(
      [
        {
          tenantId,
          name: label,
          normalizedName: label.toLowerCase(),
          rate,
          taxType: "GST",
          status: "ACTIVE",
          isSystem: false,
          createdBy: userId || null,
          updatedBy: userId || null,
        },
      ],
      { session },
    );
    return created.rate;
  }

  if (existingAny.status !== "ACTIVE") {
    throw createError(`Tax rate "${rate}%" is inactive`, 409);
  }

  const taxRate = existingAny;

  const locked = await TaxRate.updateOne(
    {
      _id: taxRate._id,
      tenantId,
      status: "ACTIVE",
      __v: taxRate.__v,
    },
    {
      $inc: {
        __v: 1,
      },
    },
    {
      session,
      timestamps: false,
    },
  );

  if (locked.modifiedCount !== 1) {
    throw createError("Tax rate changed. Reload and try again.", 409);
  }

  return taxRate.rate;
};

module.exports = {
  resolveTaxRate,
};
