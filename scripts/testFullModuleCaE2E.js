/* eslint-disable no-console */
/**
 * Full-Module End-to-End Accounting, Inventory & CA Audit Verification Script
 * ---------------------------------------------------------------------------
 * Provisions an isolated temporary tenant database, runs real services across:
 *   Bank -> Capital JV -> TaxConfig & TDS -> Supplier & Customer & Products ->
 *   Purchase Order -> Goods Receipt -> Purchase Bill (GST + TDS) ->
 *   Purchase Return -> Supplier Payment -> TDS Challan ->
 *   Sales Quotation (Draft/Issue/Accept) -> Sales Order -> Delivery Note ->
 *   Sales Invoice (from Order) -> Sales Return -> Direct Sales Invoice ->
 *   Customer Receipt -> Expense -> Credit Note -> Debit Note -> Stock Adjustment
 * Then inspects every Journal Voucher, Ledger balance, Trial Balance,
 * Balance Sheet, Profit & Loss, GST Summary, Stock balance, and runs
 * `auditTenant` (1-paisa precision) before dropping the temporary database.
 *
 * Usage:
 *   node scripts/testFullModuleCaE2E.js
 */

require("dotenv").config();

const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");
const mongoose = require("mongoose");

const { getTenantDatabaseName } = require("../src/tenancy/tenantDatabaseNames");
const {
  provisionTenantDatabase,
} = require("../src/tenancy/provisionTenantDatabase");
const {
  getReadyTenantConnection,
} = require("../src/tenancy/tenantConnectionManager");
const {
  getTenantAccountingModels,
} = require("../src/tenancy/tenantAccountingModels");

const bankService = require("../src/modules/banks/bank.service");
const taxConfigurationService = require("../src/modules/accounting/taxconfiguration/taxConfiguration.service");
const tdsService = require("../src/modules/accounting/tds/tds.service");
const journalService = require("../src/modules/accounting/journals/journal.service");
const supplierService = require("../src/modules/suppliers/supplier.service");
const customerService = require("../src/modules/customers/customer.service");
const productService = require("../src/modules/products/product.service");
const purchaseOrderService = require("../src/modules/purchase-orders/purchaseOrder.service");
const goodsReceiptService = require("../src/modules/goods-receipts/goodsReceipt.service");
const purchaseBillService = require("../src/modules/purchase-bills/purchaseBill.service");
const purchaseReturnService = require("../src/modules/purchase-returns/purchaseReturn.service");
const supplierPaymentService = require("../src/modules/supplier-payments/supplierPayment.service");
const salesQuotationService = require("../src/modules/sales-quotations/salesQuotation.service");
const salesOrderService = require("../src/modules/sales-orders/salesOrder.service");
const deliveryNoteService = require("../src/modules/delivery-notes/deliveryNote.service");
const salesInvoiceFromOrderService = require("../src/modules/sales-invoices/salesInvoiceFromOrder.service");
const salesInvoiceService = require("../src/modules/sales-invoices/salesInvoice.service");
const salesReturnService = require("../src/modules/sales-returns/salesReturn.service");
const customerReceiptService = require("../src/modules/customer-receipts/customerReceipt.service");
const expenseService = require("../src/modules/accounting/Expenses/expense.service");
const noteService = require("../src/modules/accounting/Note/note.service");
const stockAdjustmentService = require("../src/modules/Inventory/stock-adjustments/stockAdjustment.service");
const payrollService = require("../src/modules/hr/payroll.service");
const Employee = require("../src/modules/hr/employee.model");
const SalarySlip = require("../src/modules/hr/payroll.model");

const {
  getTrialBalance,
} = require("../src/modules/accounting/journals/trialBalance/trialBalance.service");
const {
  getBalanceSheet,
} = require("../src/modules/accounting/journals/balancesheet/balanceSheet.service");
const {
  getProfitLoss,
} = require("../src/modules/accounting/ProfitLoss/profitLoss.service");
const {
  getGstSummary,
} = require("../src/modules/accounting/gstsummary/gstSummary.service");
const { auditTenant, fmtRs } = require("./caAuditAllTenants");

const todayIso = () => new Date().toISOString().slice(0, 10);
const futureIso = (days = 7) =>
  new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);

const runWithTx = async (connection, fn) => {
  const session = await connection.startSession();
  try {
    let out;
    await session.withTransaction(async () => {
      out = await fn(session);
    });
    return out;
  } finally {
    await session.endSession();
  }
};

async function run() {
  if (process.env.TENANT_DATABASES_ENABLED !== "true") {
    throw new Error("TENANT_DATABASES_ENABLED=true is required in .env");
  }

  const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!uri) {
    throw new Error("MONGO_URI is required in .env");
  }

  await mongoose.connect(uri, { serverSelectionTimeoutMS: 15000 });

  const userId = new mongoose.Types.ObjectId();
  const tenantId = new mongoose.Types.ObjectId();
  const databaseKey = `test_e2e_${randomBytes(4).toString("hex")}`;
  const databaseName = getTenantDatabaseName(databaseKey);

  const tenant = {
    _id: tenantId,
    clientCode: "E2ETEST",
    businessName: "TrueBill CA Full E2E Test",
    databaseKey,
    databaseName,
    storageMode: "DEDICATED",
    provisioningStatus: "PROVISIONING",
    isActive: true,
    status: "active",
  };

  let tenantConn = null;

  try {
    console.log("=================================================================");
    console.log("  FULL-MODULE CA ACCOUNTING & ERP E2E TEST");
    console.log(`  Isolated Test DB: ${databaseName}`);
    console.log("=================================================================\n");

    // 1. Provision Tenant DB
    await provisionTenantDatabase({ tenant, userId });
    tenant.provisioningStatus = "READY";
    tenantConn = getReadyTenantConnection(tenant);
    const models = getTenantAccountingModels(tenantConn);

    // Ensure additional optional module collections exist before starting transactions
    for (const modelName of [
      "SalesOrder",
      "SalesReturn",
      "Expense",
      "AccountingNote",
      "TdsNature",
      "TdsDeduction",
      "TdsChallan",
    ]) {
      if (models[modelName]) {
        await models[modelName].createCollection().catch(() => {});
      }
    }

    // Resolve key system ledgers & groups
    const ledgers = await models.Ledger.find({ tenantId }).lean();
    const byCode = new Map(ledgers.map((l) => [l.code, l]));

    // Seed Tax Configuration (Karnataka 29)
    await taxConfigurationService.saveTaxConfiguration({
      tenant,
      userId,
      ipAddress: "127.0.0.1",
      payload: {
        registrationType: "REGULAR",
        gstin: "29AABCT1234A1Z5",
        defaultGstRate: 18,
        outputCgstLedgerId: byCode.get("OUTPUT_CGST")._id.toString(),
        outputSgstLedgerId: byCode.get("OUTPUT_SGST")._id.toString(),
        outputIgstLedgerId: byCode.get("OUTPUT_IGST")._id.toString(),
        inputCgstLedgerId: byCode.get("INPUT_CGST")._id.toString(),
        inputSgstLedgerId: byCode.get("INPUT_SGST")._id.toString(),
        inputIgstLedgerId: byCode.get("INPUT_IGST")._id.toString(),
      },
    });
    console.log("1. Provisioned DB & Tax Configuration (29AABCT1234A1Z5)");

    // Create Capital ledger (EQUITY) & Office Rent expense ledger (EXPENSE) + TDS ledger/nature
    const capitalGroup = await models.LedgerGroup.findOne({
      tenantId,
      nature: "EQUITY",
      isActive: true,
    }).lean();
    const expenseGroup = await models.LedgerGroup.findOne({
      tenantId,
      code: "INDIRECT_EXPENSES",
      isActive: true,
    }).lean();
    const taxLiabGroup = await models.LedgerGroup.findOne({
      tenantId,
      code: "DUTIES_TAXES_LIABILITY",
      isActive: true,
    }).lean();
    assert.ok(capitalGroup && expenseGroup && taxLiabGroup, "Base ledger groups missing");

    const [capitalLedger, rentLedger, tdsLedger] = await models.Ledger.create([
      {
        tenantId,
        ledgerGroupId: capitalGroup._id,
        code: "CAPITAL",
        name: "Proprietor Capital",
        type: "ACCOUNT",
        nature: "EQUITY",
        normalBalance: "CREDIT",
        openingBalance: 0,
        openingBalanceType: "CREDIT",
        currentBalance: 0,
        currentBalanceType: "CREDIT",
        isActive: true,
        createdBy: userId,
        updatedBy: userId,
      },
      {
        tenantId,
        ledgerGroupId: expenseGroup._id,
        code: "OFFICE_RENT",
        name: "Office Rent & Utilities",
        type: "ACCOUNT",
        nature: "EXPENSE",
        normalBalance: "DEBIT",
        openingBalance: 0,
        openingBalanceType: "DEBIT",
        currentBalance: 0,
        currentBalanceType: "DEBIT",
        isActive: true,
        createdBy: userId,
        updatedBy: userId,
      },
      {
        tenantId,
        ledgerGroupId: taxLiabGroup._id,
        code: "TDS_194C",
        name: "TDS Payable 194C",
        type: "TAX",
        nature: "LIABILITY",
        normalBalance: "CREDIT",
        openingBalance: 0,
        openingBalanceType: "CREDIT",
        currentBalance: 0,
        currentBalanceType: "CREDIT",
        isActive: true,
        createdBy: userId,
        updatedBy: userId,
      },
    ]);

    const tdsNature = await tdsService.createNature({
      tenant,
      connection: tenantConn,
      userId,
      body: {
        section: "194C",
        paymentCode: "94C",
        name: "Payment to Contractors",
        rates: [
          { deducteeType: "COMPANY", withPanPercent: 1, withoutPanPercent: 20 },
          { deducteeType: "ALL", withPanPercent: 1, withoutPanPercent: 20 },
        ],
        singleThresholdPaise: 3000000, // ₹30,000
        annualThresholdPaise: 10000000,
        effectiveFrom: "2024-04-01",
        tdsLedgerId: tdsLedger._id.toString(),
      },
    });

    // 2. Create Bank & Capital Infusion (Dr Bank ₹5,00,000 / Cr Capital ₹5,00,000)
    const bank = await bankService.createBank({
      tenant,
      userId,
      ipAddress: "127.0.0.1",
      payload: {
        accountName: "HDFC Business Current",
        accountHolderName: "TrueBill CA Test Pvt Ltd",
        bankName: "HDFC Bank",
        branchName: "Koramangala",
        accountNumber: "50200099887766",
        ifscCode: "HDFC0000123",
        accountType: "CURRENT",
        openingBalance: 0,
        status: "ACTIVE",
      },
    });
    const bankLedger = await models.Ledger.findOne({
      tenantId,
      referenceType: "BANK",
      referenceId: bank._id,
    }).lean();
    assert.ok(bankLedger, "Bank ledger missing");

    const capitalJv = await runWithTx(tenantConn, (session) =>
      journalService.postJournal({
        tenant,
        connection: tenantConn,
        userId,
        postingDate: todayIso(),
        sourceType: "MANUAL_JOURNAL",
        sourceId: new mongoose.Types.ObjectId(),
        sourceNumber: "CAP-001",
        narration: "Initial proprietor capital infusion into HDFC Bank",
        lines: [
          { ledgerId: bankLedger._id, debitPaise: 50000000, creditPaise: 0 },
          { ledgerId: capitalLedger._id, debitPaise: 0, creditPaise: 50000000 },
        ],
        session,
      }),
    );
    console.log(`2. Created Bank ${bank.bankCode} & Capital JV ${capitalJv.journalNumber} (₹5,00,000.00)`);

    // 3. Create Supplier, Customer, Goods Product & Service Product
    const supplier = await supplierService.createSupplier({
      tenant,
      userId,
      ipAddress: "127.0.0.1",
      payload: {
        supplierName: "Bharat Steels Pvt Ltd",
        supplierType: "Business",
        contactPerson: "Ramesh Kumar",
        phone: "9845011223",
        email: "accounts@bharatsteels.example",
        gstNo: "29AABCB1111A1Z5",
        state: "Karnataka",
        country: "India",
        paymentTerms: "Net 30",
        openingBalance: 0,
        openingBalanceType: "CREDIT",
        status: "Active",
      },
    });

    const customer = await customerService.createCustomer({
      tenant,
      userId,
      ipAddress: "127.0.0.1",
      payload: {
        customerName: "Apex Traders Pvt Ltd",
        customerType: "Business",
        contactPerson: "Suresh Nair",
        phone: "9845099887",
        email: "finance@apextraders.example",
        gstNo: "29AABCA2222B1Z5",
        billingAddress: "14 MG Road, Bengaluru 560001",
        shippingAddress: "14 MG Road, Bengaluru 560001",
        state: "Karnataka",
        country: "India",
        paymentTerms: "Net 30",
        creditLimit: 500000,
        creditDays: 30,
        openingBalance: 0,
        openingBalanceType: "DEBIT",
        status: "Active",
        priceList: "Standard",
      },
    });

    const steelBar = await productService.createProduct({
      tenant,
      userId,
      ipAddress: "127.0.0.1",
      payload: {
        name: "TMT Steel Bar 12mm",
        type: "GOODS",
        unit: "NOS",
        gstRate: 18,
        purchasePrice: 500,
        salePrice: 800,
        trackInventory: true,
        openingStock: 0,
        openingStockRate: 0,
        reorderLevel: 10,
        status: "ACTIVE",
      },
    });

    const freightService = await productService.createProduct({
      tenant,
      userId,
      ipAddress: "127.0.0.1",
      payload: {
        name: "Freight & Unloading Service",
        type: "SERVICE",
        unit: "NOS",
        gstRate: 18,
        purchasePrice: 200,
        salePrice: 300,
        trackInventory: false,
        status: "ACTIVE",
      },
    });
    console.log(
      `3. Created Supplier ${supplier.supplierCode}, Customer ${customer.customerCode}, Products ${steelBar.productCode} & ${freightService.productCode}`,
    );

    // 4. Purchase Flow: PO -> GRN -> Purchase Bill (GST + TDS) -> Purchase Return -> Supplier Payment -> TDS Challan
    const po = await purchaseOrderService.createOrder({
      tenant,
      userId,
      ipAddress: "127.0.0.1",
      payload: {
        creationMode: "DIRECT",
        supplierId: supplier._id.toString(),
        orderDate: todayIso(),
        expectedDeliveryDate: todayIso(),
        taxMode: "INTRA_STATE",
        paymentTerms: "Net 30",
        items: [
          {
            productId: steelBar._id.toString(),
            quantity: 100,
            unitRatePaise: 50000,
            discountPercent: 0,
            gstRate: 18,
          },
        ],
      },
    });
    assert.equal(po.totalAmountPaise, 5900000, "PO001 total must be ₹59,000.00");

    const grnRes = await goodsReceiptService.createReceipt({
      tenant,
      userId,
      ipAddress: "127.0.0.1",
      payload: {
        requestId: randomUUID(),
        creationMode: "PURCHASE_ORDER",
        sourceOrderId: po._id.toString(),
        sourceOrderVersion: po.__v,
        receiptDate: todayIso(),
        notes: "Received 100 TMT Steel Bars",
        items: [
          {
            orderLineId: po.items[0].lineId.toString(),
            quantity: 100,
          },
        ],
      },
    });
    const grn = grnRes.receipt;

    let prodDoc = await models.Product.findById(steelBar._id).lean();
    assert.equal(prodDoc.currentStock, 100, "Stock after GRN must be 100");

    // Post Purchase Bill with 1% TDS on ₹50,000 = ₹500; Total = ₹59,000; Net Payable = ₹58,500
    const pb = await purchaseBillService.createPurchaseBill({
      tenant,
      userId,
      ipAddress: "127.0.0.1",
      payload: {
        action: "SAVE_AND_POST",
        supplierId: supplier._id.toString(),
        sourceGoodsReceiptId: grn._id.toString(),
        supplierInvoiceNumber: "BS-2026-101",
        billDate: todayIso(),
        dueDate: futureIso(30),
        paymentTerms: "Net 30",
        taxMode: "INTRASTATE",
        updateStock: false, // Stock already updated by GRN001
        items: [
          {
            productId: steelBar._id.toString(),
            quantity: 100,
            unitRate: 500,
            discountPercent: 0,
            gstRate: 18,
            taxCreditEligible: true,
          },
        ],
        tds: {
          natureId: tdsNature._id.toString(),
          deducteeType: "COMPANY",
          pan: "AABCB1111A",
        },
      },
    });
    assert.equal(pb.totalAmountPaise, 5900000);
    assert.equal(pb.tdsAmountPaise, 50000, "1% TDS on ₹50,000 must be ₹500.00");
    assert.equal(pb.outstandingAmountPaise, 5850000, "PB net payable must be ₹58,500.00");

    // Purchase Return: return 10 units -> Taxable ₹5,000 + CGST ₹450 + SGST ₹450 = ₹5,900
    const prRetRes = await purchaseReturnService.createReturn({
      tenant,
      userId,
      ipAddress: "127.0.0.1",
      payload: {
        requestId: randomUUID(),
        purchaseBillId: pb._id.toString(),
        billVersion: pb.__v,
        returnDate: todayIso(),
        reason: "10 bent bars returned to supplier",
        items: [{ productId: steelBar._id.toString(), quantity: 10 }],
      },
    });
    const prRet = prRetRes.purchaseReturn;
    assert.equal(prRet.totalAmountPaise, 590000);

    prodDoc = await models.Product.findById(steelBar._id).lean();
    assert.equal(prodDoc.currentStock, 90, "Stock after PRN must be 90");

    let supDoc = await models.Supplier.findById(supplier._id).lean();
    assert.equal(supDoc.payableBalance, 52600, "Supplier AP after PRN must be ₹52,600");

    // Supplier Payment: settle full remaining ₹52,600 from HDFC Bank
    const spRes = await supplierPaymentService.createSupplierPayment({
      tenant,
      userId,
      ipAddress: "127.0.0.1",
      payload: {
        requestId: randomUUID(),
        supplierId: supplier._id.toString(),
        paymentLedgerId: bankLedger._id.toString(),
        paymentDate: todayIso(),
        paymentMethod: "BANK_TRANSFER",
        referenceNumber: "UTR-SUP-001",
        amount: 52600,
        allocations: [{ purchaseBillId: pb._id.toString(), amount: 52600 }],
      },
    });
    supDoc = await models.Supplier.findById(supplier._id).lean();
    assert.equal(supDoc.payableBalance, 0, "Supplier AP after full payment must be 0");

    // Deposit ₹500 TDS Challan from Bank
    const tdsDed = await models.TdsDeduction.findOne({ tenantId }).lean();
    assert.ok(tdsDed, "TdsDeduction missing");
    const tdsChallan = await runWithTx(tenantConn, (session) =>
      tdsService.payChallan({
        tenant,
        connection: tenantConn,
        userId,
        body: {
          bsrCode: "0001234",
          challanSerialNo: "55667",
          depositDate: todayIso(),
          bankLedgerId: bankLedger._id.toString(),
          deductionIds: [tdsDed._id.toString()],
        },
        session,
      }),
    );

    console.log(
      `4. Purchase Flow OK: ${po.orderNumber} -> ${grn.receiptNumber} -> ${pb.billNumber} (TDS ₹500) -> ${prRet.returnNumber} -> ${spRes.payment.paymentNumber} -> Challan ${tdsChallan.challanNumber}`,
    );

    // 5. Sales Flow: Quotation -> SO -> Delivery Note -> Sales Invoice -> Sales Return -> Direct Invoice -> Receipt
    const sqDraft = await salesQuotationService.createQuotation({
      tenant,
      userId,
      ipAddress: "127.0.0.1",
      payload: {
        customerId: customer._id.toString(),
        quotationDate: todayIso(),
        validUntil: futureIso(7),
        paymentTerms: "Net 30",
        taxMode: "INTRA_STATE",
        items: [
          {
            productId: steelBar._id.toString(),
            quantity: 40,
            unitRatePaise: 80000,
            discountPercent: 10, // ₹32,000 - ₹3,200 = ₹28,800 taxable + 18% GST (₹5,184) = ₹33,984
            gstRate: 18,
          },
          {
            productId: freightService._id.toString(),
            quantity: 1,
            unitRatePaise: 30000, // ₹300 taxable + 18% GST (₹54) = ₹354
            discountPercent: 0,
            gstRate: 18,
          },
        ],
      },
    });
    assert.equal(sqDraft.totalAmountPaise, 3433800, "SQ001 must be ₹34,338.00");

    const sqIssued = await salesQuotationService.issueQuotation({
      tenant,
      userId,
      ipAddress: "127.0.0.1",
      quotationId: sqDraft._id.toString(),
      payload: { version: sqDraft.__v },
    });
    const sqAccepted = await salesQuotationService.acceptQuotation({
      tenant,
      userId,
      ipAddress: "127.0.0.1",
      quotationId: sqIssued._id.toString(),
      payload: {
        version: sqIssued.__v,
        acceptanceReference: "PO-CUST-99",
      },
    });

    const soCreated = await salesOrderService.convertQuotationToSalesOrder({
      tenant,
      userId,
      ipAddress: "127.0.0.1",
      quotationId: sqAccepted._id.toString(),
      payload: { version: sqAccepted.__v, orderDate: todayIso() },
    });
    const soConfirmed = await salesOrderService.confirmSalesOrder({
      tenant,
      userId,
      ipAddress: "127.0.0.1",
      orderNumber: soCreated.orderNumber,
      version: soCreated.__v,
    });

    // Delivery Note for 40 Goods units
    const dnCreated = await deliveryNoteService.createDeliveryNoteFromOrder({
      tenant,
      userId,
      ipAddress: "127.0.0.1",
      orderNumber: soConfirmed.orderNumber,
      payload: {
        deliveryDate: todayIso(),
        shippingAddress: "14 MG Road, Bengaluru 560001",
        items: [
          {
            salesOrderLineId: soConfirmed.items[0].lineId.toString(),
            quantity: 40,
          },
        ],
      },
    });
    const dnDispatched = await deliveryNoteService.dispatchDeliveryNote({
      tenant,
      userId,
      ipAddress: "127.0.0.1",
      deliveryNoteNumber: dnCreated.deliveryNoteNumber,
      payload: { version: dnCreated.__v },
    });
    const dnDelivered = await deliveryNoteService.deliverDeliveryNote({
      tenant,
      userId,
      ipAddress: "127.0.0.1",
      deliveryNoteNumber: dnDispatched.deliveryNoteNumber,
      payload: {
        version: dnDispatched.__v,
        receivedByName: "Suresh Nair",
      },
    });

    prodDoc = await models.Product.findById(steelBar._id).lean();
    assert.equal(prodDoc.currentStock, 50, "Stock after Delivery Note must be 50");

    // Convert confirmed SO -> Sales Invoice (updateStock: false) and Post
    const soFresh = await models.SalesOrder.findById(soConfirmed._id).lean();
    const si1Draft = await salesInvoiceFromOrderService.createInvoiceFromSalesOrder({
      tenant,
      userId,
      ipAddress: "127.0.0.1",
      orderNumber: soFresh.orderNumber,
      payload: {
        version: soFresh.__v,
        invoiceDate: todayIso(),
        dueDate: todayIso(),
      },
    });
    const si1 = await salesInvoiceService.postSalesInvoice({
      tenant,
      userId,
      ipAddress: "127.0.0.1",
      invoiceNumber: si1Draft.invoiceNumber,
    });
    assert.equal(si1.totalAmountPaise, 3433800);

    // Sales Return: return 5 units from SI001 -> 5 * ₹720 = ₹3,600 + 18% GST (₹648) = ₹4,248
    const srCreated = await salesReturnService.createSalesReturn({
      tenant,
      userId,
      ipAddress: "127.0.0.1",
      payload: {
        invoiceNumber: si1.invoiceNumber,
        returnDate: todayIso(),
        reason: "Excess quantity returned by customer",
        updateStock: true,
        items: [{ invoiceItemIndex: 0, quantity: 5 }],
      },
    });
    const srPosted = await salesReturnService.postSalesReturn({
      tenant,
      userId,
      ipAddress: "127.0.0.1",
      returnNumber: srCreated.returnNumber,
    });
    assert.equal(srPosted.totalAmountPaise, 424800, "SR001 must be ₹4,248.00");

    prodDoc = await models.Product.findById(steelBar._id).lean();
    assert.equal(prodDoc.currentStock, 55, "Stock after Sales Return must be 55");

    let custDoc = await models.Customer.findById(customer._id).lean();
    assert.equal(
      custDoc.receivableBalance,
      30090,
      "Customer receivableBalance after Sales Return must be ₹30,090 (verifying bug fix!)",
    );

    let si1Doc = await models.SalesInvoice.findById(si1._id).lean();
    assert.equal(si1Doc.returnedAmountPaise, 424800, "SI001 returnedAmountPaise must be ₹4,248.00");
    assert.equal(si1Doc.outstandingAmountPaise, 3009000, "SI001 outstandingAmountPaise after SR001 must be ₹30,090.00");

    // Second Direct Sales Invoice SI002: 10 units @ ₹850 + 18% GST = ₹10,030
    const si2 = await salesInvoiceService.createSalesInvoice({
      tenant,
      userId,
      ipAddress: "127.0.0.1",
      payload: {
        action: "SAVE_AND_POST",
        customerId: customer._id.toString(),
        invoiceDate: todayIso(),
        dueDate: todayIso(),
        paymentTerms: "Net 30",
        taxMode: "INTRA_STATE",
        updateStock: true,
        items: [
          {
            productId: steelBar._id.toString(),
            quantity: 10,
            unitRate: 850,
            discountPercent: 0,
            gstRate: 18,
          },
        ],
      },
    });
    assert.equal(si2.totalAmountPaise, 1003000);

    prodDoc = await models.Product.findById(steelBar._id).lean();
    assert.equal(prodDoc.currentStock, 45, "Stock after SI002 must be 45");

    // Customer Receipt: receive ₹30,090 for SI001 + ₹10,030 for SI002 = ₹40,120 -> Customer balance 0!
    const crRes = await customerReceiptService.createCustomerReceipt({
      tenant,
      userId,
      ipAddress: "127.0.0.1",
      payload: {
        requestId: randomUUID(),
        customerId: customer._id.toString(),
        receiptLedgerId: bankLedger._id.toString(),
        receiptDate: todayIso(),
        receiptMethod: "BANK_TRANSFER",
        referenceNumber: "NEFT-CUST-001",
        amount: 40120,
        allocations: [
          { salesInvoiceId: si1._id.toString(), amount: 30090 },
          { salesInvoiceId: si2._id.toString(), amount: 10030 },
        ],
      },
    });
    custDoc = await models.Customer.findById(customer._id).lean();
    assert.equal(custDoc.receivableBalance, 0, "Customer AR after receipt must be ₹0");

    si1Doc = await models.SalesInvoice.findById(si1._id).lean();
    assert.equal(si1Doc.outstandingAmountPaise, 0, "SI001 outstandingAmountPaise must be 0 after net receipt");
    assert.equal(si1Doc.paymentStatus, "SETTLED", "SI001 paymentStatus must be SETTLED");

    console.log(
      `5. Sales Flow OK: ${sqAccepted.quotationNumber} -> ${soConfirmed.orderNumber} -> ${dnDelivered.deliveryNoteNumber} -> ${si1.invoiceNumber} -> ${srPosted.returnNumber} & ${si2.invoiceNumber} -> ${crRes.receipt.receiptNumber}`,
    );

    // 6. Expense, Credit Note, Debit Note & Stock Adjustment
    const exCreated = await expenseService.createExpense({
      tenant,
      userId,
      ipAddress: "127.0.0.1",
      payload: {
        requestId: randomUUID(),
        expenseDate: todayIso(),
        paymentMode: "PAID",
        paymentMethod: "BANK_TRANSFER",
        paymentLedgerId: bankLedger._id.toString(),
        taxMode: "GST",
        inputGstLedgerId: byCode.get("INPUT_CGST")._id.toString(),
        referenceNumber: "RENT-MAY",
        payeeName: "Sunshine Properties",
        lines: [
          {
            expenseLedgerId: rentLedger._id.toString(),
            description: "Monthly warehouse & office rent",
            amount: 2000,
            gstRate: 18,
          },
        ],
      },
    });
    const exApproved = await expenseService.approveExpense({
      tenant,
      userId,
      ipAddress: "127.0.0.1",
      expenseNumber: exCreated.expense.expenseNumber,
    });

    // Credit Note ₹1,000 + ₹180 GST = ₹1,180 to Customer
    const creditNote = await runWithTx(tenantConn, (session) =>
      noteService.createNote({
        tenant,
        connection: tenantConn,
        userId,
        body: {
          noteType: "CREDIT_NOTE",
          partyType: "CUSTOMER",
          partyId: customer._id.toString(),
          partyLedgerId: customer.ledgerId.toString(),
          partyName: customer.customerName,
          partyGstin: customer.gstNo,
          originalDocNumber: si2.invoiceNumber,
          originalDocDate: todayIso(),
          adjustmentLedgerId: byCode.get("SALES_RETURN")._id.toString(),
          noteDate: todayIso(),
          reason: "RATE_DIFFERENCE",
          isInterState: false,
          narration: "Volume rebate credit note",
          lines: [{ description: "Post-sale rate rebate", taxablePaise: 100000, gstRate: 18 }],
        },
        session,
      }),
    );

    // Debit Note ₹500 + ₹90 GST = ₹590 to Supplier
    const debitNote = await runWithTx(tenantConn, (session) =>
      noteService.createNote({
        tenant,
        connection: tenantConn,
        userId,
        body: {
          noteType: "DEBIT_NOTE",
          partyType: "SUPPLIER",
          partyId: supplier._id.toString(),
          partyLedgerId: supplier.ledgerId.toString(),
          partyName: supplier.supplierName,
          partyGstin: supplier.gstNo,
          originalDocNumber: pb.billNumber,
          originalDocDate: todayIso(),
          adjustmentLedgerId: byCode.get("PURCHASE_RETURN")._id.toString(),
          noteDate: todayIso(),
          reason: "RATE_DIFFERENCE",
          isInterState: false,
          narration: "Supplier weight shortage debit note",
          lines: [{ description: "Rate adjustment", taxablePaise: 50000, gstRate: 18 }],
        },
        session,
      }),
    );

    // Stock Adjustment DECREASE 2 units (45 -> 43)
    const stockAdj = await stockAdjustmentService.createStockAdjustment({
      tenant,
      userId,
      ipAddress: "127.0.0.1",
      payload: {
        productCode: steelBar.productCode,
        adjustmentType: "DECREASE",
        quantity: 2,
        reason: "DAMAGE",
        notes: "2 damaged bars scrapped during QA",
      },
    });
    prodDoc = await models.Product.findById(steelBar._id).lean();
    assert.equal(prodDoc.currentStock, 43, "Final stock must be 43 units");

    // Payroll E2E: Employee -> Generate Slip -> Mark Salary Paid (posts Double-Entry PAYROLL JV)
    const emp = await Employee.create({
      tenantId,
      employeeCode: "EMP001",
      name: "Karthik Rao",
      designation: "Accountant",
      department: "Finance",
      status: "Active",
      salaryStructure: {
        basicSalary: 20000,
        hra: 5000,
        grossSalary: 25000,
        netSalary: 25000,
      },
      createdBy: userId,
      updatedBy: userId,
    });
    const now = new Date();
    const payrollResult = await payrollService.generateMonthlyPayroll({
      tenant,
      userId,
      month: now.getUTCMonth() + 1,
      year: now.getUTCFullYear(),
      workingDays: 30,
    });
    assert.equal(payrollResult.count, 1);
    const paidSlip = await payrollService.markSalaryPaid({
      tenant,
      userId,
      id: payrollResult.slips[0]._id,
      payload: {
        paymentMode: "BANK_TRANSFER",
        paymentLedgerId: bankLedger._id,
        paymentReference: "SAL-E2E-001",
      },
    });
    assert.ok(paidSlip.journalId, "Payroll markSalaryPaid must post an AccountingJournal");

    console.log(
      `6. Extras OK: Expense ${exApproved?.expenseNumber || exCreated.expense.expenseNumber}, Credit Note ${creditNote.noteNumber}, Debit Note ${debitNote.noteNumber}, Stock Adj ${stockAdj.adjustmentNumber}, Payroll ${paidSlip.slipNumber} (JV ${paidSlip.journalNumber})\n`,
    );

    // 7. Print All Journal Vouchers
    const journals = await models.Journal.find({ tenantId })
      .sort({ journalNumber: 1 })
      .lean();
    console.log(`--- JOURNAL VOUCHERS (${journals.length} posted) ---`);
    for (const j of journals) {
      assert.equal(j.totalDebitPaise, j.totalCreditPaise, `${j.journalNumber} Dr != Cr`);
      console.log(
        `  ${j.journalNumber} | ${j.sourceType.padEnd(17)} | ${j.sourceNumber.padEnd(10)} | Dr=${fmtRs(j.totalDebitPaise)} | Cr=${fmtRs(j.totalCreditPaise)}`,
      );
      for (const l of j.lines) {
        const side = l.debitPaise > 0 ? `Dr ${fmtRs(l.debitPaise)}` : `Cr ${fmtRs(l.creditPaise)}`;
        console.log(`      - ${l.ledgerCode.padEnd(16)} (${l.ledgerName}): ${side}`);
      }
    }

    // 8. Financial Reports
    const asOfDate = todayIso();
    const tb = await getTrialBalance({
      tenant,
      connection: tenantConn,
      query: { asOfDate, includeZero: "true" },
    });
    const bs = await getBalanceSheet({
      tenant,
      connection: tenantConn,
      query: { asOfDate, includeZero: "true" },
    });
    const pl = await getProfitLoss({
      tenant,
      fromDate: asOfDate,
      toDate: asOfDate,
      compare: "false",
    });
    const gst = await getGstSummary({
      tenant,
      fromDate: asOfDate,
      toDate: asOfDate,
      page: 1,
      limit: 20,
    });
    const plSummary = pl?.data?.summary || pl?.data || {};

    console.log("\n--- NON-ZERO LEDGER BALANCES ---");
    for (const r of tb.rows.filter((x) => !x.isZero)) {
      console.log(
        `  ${r.code.padEnd(16)} | ${r.name.padEnd(28)} | ${r.nature.padEnd(9)} | ${fmtRs(r.balancePaise)} ${r.balanceType}`,
      );
    }

    console.log("\n--- FINANCIAL STATEMENTS & TAX SUMMARIES ---");
    console.log(
      `  Trial Balance : Dr=${fmtRs(tb.totals.debitPaise)} | Cr=${fmtRs(tb.totals.creditPaise)} | Diff=${tb.totals.differencePaise}p | OpeningDiff=${tb.totals.openingDifferencePaise}p | Balanced=${tb.totals.isBalanced}`,
    );
    console.log(
      `  Balance Sheet : Assets=${fmtRs(bs.totals.assetsPaise)} | L+E+P&L=${fmtRs(bs.totals.liabilitiesPlusEquityPaise)} | Diff=${bs.totals.differencePaise}p | Balanced=${bs.totals.isBalanced}`,
    );
    console.log(
      `  Profit & Loss : Income=${fmtRs(bs.profitAndLoss.totalIncomePaise)} | Expense=${fmtRs(bs.profitAndLoss.totalExpensePaise)} | NetProfit=${fmtRs(bs.profitAndLoss.netProfitPaise)} | PL_Service=${JSON.stringify(plSummary)}`,
    );
    console.log(
      `  GST Summary   : Output=${fmtRs(gst.totals.outputPaise)} | Input=${fmtRs(gst.totals.inputPaise)} | Net=${fmtRs(gst.totals.netPaise)}`,
    );
    console.log(
      `  Bank HDFC Bal : ${fmtRs(Math.round((await models.Ledger.findById(bankLedger._id).lean()).currentBalance * 100))} Dr (5,00,000 - 52,600 - 500 + 40,120 - 2,360 - 25,000 = ₹4,59,660.00)`,
    );
    console.log(`  Final Stock   : ${prodDoc.productCode} = ${prodDoc.currentStock} NOS (Expected: 43)`);

    // Assert exact expected figures down to 1 paisa
    assert.equal(tb.totals.isBalanced, true, "Trial Balance must balance");
    assert.equal(tb.totals.differencePaise, 0, "Trial Balance diff must be 0p");
    assert.equal(bs.totals.isBalanced, true, "Balance Sheet must balance");
    assert.equal(bs.totals.differencePaise, 0, "Balance Sheet diff must be 0p");
    assert.equal(
      plSummary.netProfitPaise ?? bs.profitAndLoss.netProfitPaise,
      bs.profitAndLoss.netProfitPaise,
      "P&L NetProfit must match BS NetProfit",
    );

    const updatedBankLedger = await models.Ledger.findById(bankLedger._id).lean();
    assert.equal(Math.round(updatedBankLedger.currentBalance * 100), 45966000, "HDFC Bank must be ₹4,59,660.00");

    // 9. Run Full CA Audit Engine on this E2E Tenant
    const caReport = await auditTenant(tenant, { verbose: true });
    const crit = caReport.findings.filter((f) => f.severity === "CRITICAL");
    const high = caReport.findings.filter((f) => f.severity === "HIGH");
    console.log(
      `\n--- CA AUDIT RESULT: CRITICAL=${crit.length}, HIGH=${high.length}, TOTAL=${caReport.findings.length} ---`,
    );
    for (const f of caReport.findings) {
      console.log(`  [${f.severity}] [${f.module}] ${f.check}: ${f.message}`);
    }

    assert.equal(crit.length, 0, "CA Audit must have 0 CRITICAL findings");
    assert.equal(high.length, 0, "CA Audit must have 0 HIGH findings");

    console.log("\n✅ FULL-MODULE E2E + 1-PAISA CA AUDIT PASSED WITH 0 CRITICAL / 0 HIGH ERRORS!\n");
  } finally {
    try {
      await SalarySlip.deleteMany({ tenantId });
      await Employee.deleteMany({ tenantId });
    } catch {
      // ignore payroll test cleanup error
    }
    if (tenantConn) {
      try {
        await tenantConn.db.dropDatabase();
        await tenantConn.close();
        console.log(`Cleaned up temporary test DB: ${databaseName}`);
      } catch (cleanupErr) {
        console.warn("Cleanup warning:", cleanupErr.message);
      }
    }
    await mongoose.disconnect();
  }
}

run().catch((err) => {
  console.error("\n❌ E2E TEST FAILED:", err);
  process.exit(1);
});
