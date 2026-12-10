const createError = (message) => {
  const error = new Error(message);
  error.statusCode = 409;
  return error;
};

const safePaise = (value, label) => {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw createError(`${label} must be non-negative safe integer paise`);
  }

  return value;
};

const deriveDocumentBalances = ({
  totalAmountPaise,
  paidAmountPaise,
  returnedAmountPaise = 0,
  docLabel = "Document",
  creditField = "creditAmountPaise",
}) => {
  safePaise(totalAmountPaise, `${docLabel} total`);
  safePaise(paidAmountPaise, "Paid amount");
  safePaise(returnedAmountPaise, "Returned amount");

  if (returnedAmountPaise > totalAmountPaise) {
    throw createError(
      `Returned amount cannot exceed the original ${docLabel.toLowerCase()} total`,
    );
  }

  const net =
    BigInt(totalAmountPaise) -
    BigInt(paidAmountPaise) -
    BigInt(returnedAmountPaise);

  const outstandingAmountPaise = net > 0n ? Number(net) : 0;
  const overCreditPaise = net < 0n ? Number(-net) : 0;

  safePaise(outstandingAmountPaise, "Outstanding amount");
  safePaise(overCreditPaise, "Over-credit amount");

  const paymentStatus =
    outstandingAmountPaise === 0
      ? returnedAmountPaise > 0
        ? "SETTLED"
        : "PAID"
      : paidAmountPaise > 0
        ? "PARTIALLY_PAID"
        : "UNPAID";

  return {
    outstandingAmountPaise,
    [creditField]: overCreditPaise,
    paymentStatus,
  };
};

const assertDocumentBalances = (
  doc,
  { docLabel = "Document", numberField = "number", creditField } = {},
) => {
  const derived = deriveDocumentBalances({
    totalAmountPaise: doc.totalAmountPaise,
    paidAmountPaise: doc.paidAmountPaise,
    returnedAmountPaise: doc.returnedAmountPaise ?? 0,
    docLabel,
    creditField,
  });

  if (
    doc.outstandingAmountPaise !== derived.outstandingAmountPaise ||
    (doc[creditField] ?? 0) !== derived[creditField]
  ) {
    throw createError(
      `${docLabel} ${doc[numberField] || ""} has inconsistent payment/return balances`.trim(),
    );
  }

  return derived;
};

module.exports = {
  deriveDocumentBalances,
  assertDocumentBalances,
};
