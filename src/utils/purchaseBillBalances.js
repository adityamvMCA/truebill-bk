const {
  deriveDocumentBalances,
  assertDocumentBalances,
} = require("./documentBalances");

const OPTIONS = {
  docLabel: "Bill",
  numberField: "billNumber",
  creditField: "supplierCreditAmountPaise",
};

const derivePurchaseBillBalances = (args) =>
  deriveDocumentBalances({ ...args, ...OPTIONS });

const assertPurchaseBillBalances = (bill) =>
  assertDocumentBalances(bill, OPTIONS);

module.exports = {
  derivePurchaseBillBalances,
  assertPurchaseBillBalances,
};
