const {
  deriveDocumentBalances,
  assertDocumentBalances,
} = require("./documentBalances");

const OPTIONS = {
  docLabel: "Invoice",
  numberField: "invoiceNumber",
  creditField: "customerCreditAmountPaise",
};

const deriveSalesInvoiceBalances = (args) =>
  deriveDocumentBalances({ ...args, ...OPTIONS });

const assertSalesInvoiceBalances = (invoice) =>
  assertDocumentBalances(invoice, OPTIONS);

module.exports = {
  deriveSalesInvoiceBalances,
  assertSalesInvoiceBalances,
};
