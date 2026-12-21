"use strict";

const ExcelJS = require("exceljs");
const { buildZipBuffer } = require("./caZipBuilder");
const { toRs } = require("./caDataExtractor.service");

const xmlEscape = (value) =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");

const csvEscape = (value) => {
  const s = String(value ?? "");
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
};

const toCsv = (headers, rows) => {
  const headLine = headers.map((h) => csvEscape(h.header)).join(",");
  const lines = rows.map((row) =>
    headers.map((h) => csvEscape(row[h.key])).join(","),
  );
  return "\uFEFF" + [headLine, ...lines].join("\r\n");
};

const styleSheet = (sheet, columns, rows) => {
  sheet.columns = columns.map((c) => ({
    header: c.header,
    key: c.key,
    width: c.width || Math.max(14, String(c.header).length + 4),
  }));

  for (const row of rows) {
    sheet.addRow(row);
  }

  const headerRow = sheet.getRow(1);
  headerRow.font = { bold: true, color: { argb: "FFFFFFFF" }, size: 11 };
  headerRow.fill = {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: "FF1E40AF" },
  };
  headerRow.alignment = { vertical: "middle", horizontal: "left" };
  headerRow.height = 24;

  sheet.views = [{ state: "frozen", ySplit: 1 }];

  columns.forEach((c, idx) => {
    if (c.numFmt) {
      sheet.getColumn(idx + 1).numFmt = c.numFmt;
    }
  });
};

const buildExcelWorkbookBuffer = async (dataset) => {
  const wb = new ExcelJS.Workbook();
  wb.creator = "TrueBill ERP — CA Share";
  wb.created = new Date();

  const co = dataset.company || {};
  const ov = dataset.overview || {};

  // 1. Summary Sheet
  const sumSheet = wb.addWorksheet("Executive_Summary");
  styleSheet(
    sumSheet,
    [
      { header: "Particulars", key: "label", width: 38 },
      { header: "Value", key: "value", width: 42 },
    ],
    [
      { label: "Business Name", value: co.name || "-" },
      { label: "GSTIN", value: co.gstin || "-" },
      { label: "PAN", value: co.pan || "-" },
      { label: "Address", value: co.address || "-" },
      { label: "Period From", value: dataset.period.fromDate },
      { label: "Period To", value: dataset.period.toDate },
      { label: "Sales Invoices Count", value: ov.salesCount || 0 },
      { label: "Total Sales Value (INR)", value: ov.salesTotal || 0 },
      { label: "Output GST Tax (INR)", value: ov.salesTax || 0 },
      { label: "Sales Returns / Credit Notes (INR)", value: ov.salesReturnsTotal || 0 },
      { label: "Purchase Bills Count", value: ov.purchaseCount || 0 },
      { label: "Total Purchase Value (INR)", value: ov.purchaseTotal || 0 },
      { label: "Input GST ITC (INR)", value: ov.purchaseItc || 0 },
      { label: "Purchase Returns / Debit Notes (INR)", value: ov.purchaseReturnsTotal || 0 },
      { label: "Approved Expenses (INR)", value: ov.expenseTotal || 0 },
      { label: "Estimated Net GST (Output - Input)", value: ov.netGstPayable || 0 },
      {
        label: "Net Profit / (Loss) (INR)",
        value: ov.netProfit !== null && ov.netProfit !== undefined ? ov.netProfit : "-",
      },
      {
        label: "Trial Balance Balanced?",
        value:
          ov.trialBalanceBalanced === null || ov.trialBalanceBalanced === undefined
            ? "-"
            : ov.trialBalanceBalanced
            ? "YES (Balanced)"
            : "NO (Check Opening Diff)",
      },
    ],
  );

  // 2. Sales Register
  if (dataset.salesInvoices.length || dataset.sections.includes("salesInvoices")) {
    const s = wb.addWorksheet("Sales_Invoices");
    styleSheet(
      s,
      [
        { header: "Invoice No", key: "invoiceNumber", width: 18 },
        { header: "Date", key: "invoiceDate", width: 13 },
        { header: "Customer", key: "customerName", width: 26 },
        { header: "Customer GSTIN", key: "customerGstNo", width: 18 },
        { header: "Tax Mode", key: "taxMode", width: 13 },
        { header: "Status", key: "status", width: 12 },
        { header: "Payment", key: "paymentStatus", width: 15 },
        { header: "Taxable (INR)", key: "taxableAmount", width: 15, numFmt: "#,##0.00" },
        { header: "CGST", key: "cgstAmount", width: 13, numFmt: "#,##0.00" },
        { header: "SGST", key: "sgstAmount", width: 13, numFmt: "#,##0.00" },
        { header: "IGST", key: "igstAmount", width: 13, numFmt: "#,##0.00" },
        { header: "Total (INR)", key: "totalAmount", width: 16, numFmt: "#,##0.00" },
        { header: "Paid", key: "paidAmount", width: 14, numFmt: "#,##0.00" },
        { header: "Balance", key: "outstandingAmount", width: 14, numFmt: "#,##0.00" },
        { header: "E-Way Bill", key: "ewayBillNo", width: 16 },
        { header: "IRN", key: "irn", width: 22 },
      ],
      dataset.salesInvoices,
    );
  }

  // 3. Sales Returns
  if (dataset.salesReturns.length) {
    const s = wb.addWorksheet("Sales_Returns");
    styleSheet(
      s,
      [
        { header: "Return No", key: "returnNumber", width: 18 },
        { header: "Date", key: "returnDate", width: 13 },
        { header: "Against Invoice", key: "sourceInvoiceNumber", width: 18 },
        { header: "Customer", key: "customerName", width: 26 },
        { header: "Taxable", key: "taxableAmount", width: 14, numFmt: "#,##0.00" },
        { header: "CGST", key: "cgstAmount", width: 12, numFmt: "#,##0.00" },
        { header: "SGST", key: "sgstAmount", width: 12, numFmt: "#,##0.00" },
        { header: "IGST", key: "igstAmount", width: 12, numFmt: "#,##0.00" },
        { header: "Total", key: "totalAmount", width: 15, numFmt: "#,##0.00" },
        { header: "Reason", key: "reason", width: 26 },
      ],
      dataset.salesReturns,
    );
  }

  // 4. Purchase Register
  if (dataset.purchaseBills.length || dataset.sections.includes("purchaseBills")) {
    const s = wb.addWorksheet("Purchase_Bills");
    styleSheet(
      s,
      [
        { header: "Bill No", key: "billNumber", width: 16 },
        { header: "Supplier Inv No", key: "supplierInvoiceNumber", width: 18 },
        { header: "Bill Date", key: "billDate", width: 13 },
        { header: "Supplier", key: "supplierName", width: 26 },
        { header: "Supplier GSTIN", key: "supplierGstNo", width: 18 },
        { header: "Tax Mode", key: "taxMode", width: 13 },
        { header: "Status", key: "status", width: 12 },
        { header: "Taxable", key: "taxableAmount", width: 14, numFmt: "#,##0.00" },
        { header: "CGST", key: "cgstAmount", width: 12, numFmt: "#,##0.00" },
        { header: "SGST", key: "sgstAmount", width: 12, numFmt: "#,##0.00" },
        { header: "IGST", key: "igstAmount", width: 12, numFmt: "#,##0.00" },
        { header: "TDS", key: "tdsAmount", width: 12, numFmt: "#,##0.00" },
        { header: "Total", key: "totalAmount", width: 15, numFmt: "#,##0.00" },
        { header: "Paid", key: "paidAmount", width: 14, numFmt: "#,##0.00" },
        { header: "Balance", key: "outstandingAmount", width: 14, numFmt: "#,##0.00" },
      ],
      dataset.purchaseBills,
    );
  }

  // 5. Purchase Returns
  if (dataset.purchaseReturns.length) {
    const s = wb.addWorksheet("Purchase_Returns");
    styleSheet(
      s,
      [
        { header: "Return No", key: "returnNumber", width: 18 },
        { header: "Date", key: "returnDate", width: 13 },
        { header: "Against Bill", key: "billNumber", width: 18 },
        { header: "Supplier", key: "supplierName", width: 26 },
        { header: "Taxable", key: "taxableAmount", width: 14, numFmt: "#,##0.00" },
        { header: "CGST", key: "cgstAmount", width: 12, numFmt: "#,##0.00" },
        { header: "SGST", key: "sgstAmount", width: 12, numFmt: "#,##0.00" },
        { header: "IGST", key: "igstAmount", width: 12, numFmt: "#,##0.00" },
        { header: "Total", key: "totalAmount", width: 15, numFmt: "#,##0.00" },
        { header: "Reason", key: "reason", width: 26 },
      ],
      dataset.purchaseReturns,
    );
  }

  // 6. GSTR-1 B2B & HSN
  if (dataset.gstr1) {
    const b2bRows = (dataset.gstr1.b2b || []).map((r) => ({
      gstin: r.gstin || "",
      customerName: r.customerName || "",
      documentNumber: r.documentNumber || "",
      documentDate: r.documentDate ? String(r.documentDate).slice(0, 10) : "",
      placeOfSupply: r.placeOfSupply || "",
      taxable: toRs(r.taxablePaise),
      cgst: toRs(r.cgstPaise),
      sgst: toRs(r.sgstPaise),
      igst: toRs(r.igstPaise),
      total: toRs(r.totalPaise),
    }));
    styleSheet(
      wb.addWorksheet("GSTR1_B2B"),
      [
        { header: "Receiver GSTIN", key: "gstin", width: 18 },
        { header: "Customer Name", key: "customerName", width: 24 },
        { header: "Invoice No", key: "documentNumber", width: 18 },
        { header: "Date", key: "documentDate", width: 13 },
        { header: "POS", key: "placeOfSupply", width: 10 },
        { header: "Taxable", key: "taxable", width: 14, numFmt: "#,##0.00" },
        { header: "CGST", key: "cgst", width: 12, numFmt: "#,##0.00" },
        { header: "SGST", key: "sgst", width: 12, numFmt: "#,##0.00" },
        { header: "IGST", key: "igst", width: 12, numFmt: "#,##0.00" },
        { header: "Invoice Value", key: "total", width: 15, numFmt: "#,##0.00" },
      ],
      b2bRows,
    );

    const hsnRows = (dataset.gstr1.hsn || []).map((r) => ({
      hsnSacCode: r.hsnSacCode || "-",
      unit: r.unit || "-",
      gstRate: r.gstRate || 0,
      quantity: r.quantity || 0,
      taxable: toRs(r.taxablePaise),
      cgst: toRs(r.cgstPaise),
      sgst: toRs(r.sgstPaise),
      igst: toRs(r.igstPaise),
      total: toRs(r.totalPaise),
    }));
    styleSheet(
      wb.addWorksheet("GSTR1_HSN"),
      [
        { header: "HSN/SAC", key: "hsnSacCode", width: 14 },
        { header: "UQC", key: "unit", width: 10 },
        { header: "Rate %", key: "gstRate", width: 10 },
        { header: "Qty", key: "quantity", width: 12 },
        { header: "Taxable", key: "taxable", width: 14, numFmt: "#,##0.00" },
        { header: "CGST", key: "cgst", width: 12, numFmt: "#,##0.00" },
        { header: "SGST", key: "sgst", width: 12, numFmt: "#,##0.00" },
        { header: "IGST", key: "igst", width: 12, numFmt: "#,##0.00" },
        { header: "Total Value", key: "total", width: 15, numFmt: "#,##0.00" },
      ],
      hsnRows,
    );
  }

  // 7. Expenses & TDS
  if (dataset.expenses.length) {
    styleSheet(
      wb.addWorksheet("Expenses"),
      [
        { header: "Expense No", key: "expenseNumber", width: 16 },
        { header: "Date", key: "expenseDate", width: 13 },
        { header: "Status", key: "status", width: 12 },
        { header: "Payee", key: "payee", width: 22 },
        { header: "Mode", key: "paymentMethod", width: 14 },
        { header: "Taxable", key: "taxableTotal", width: 14, numFmt: "#,##0.00" },
        { header: "GST Tax", key: "taxTotal", width: 12, numFmt: "#,##0.00" },
        { header: "TDS", key: "tdsAmount", width: 12, numFmt: "#,##0.00" },
        { header: "Total", key: "totalAmount", width: 14, numFmt: "#,##0.00" },
        { header: "Notes", key: "notes", width: 26 },
      ],
      dataset.expenses,
    );
  }

  if (dataset.tdsDeductions.length) {
    styleSheet(
      wb.addWorksheet("TDS_Register"),
      [
        { header: "Deduction No", key: "deductionNumber", width: 16 },
        { header: "Date", key: "deductionDate", width: 13 },
        { header: "Section", key: "section", width: 10 },
        { header: "Party", key: "partyName", width: 24 },
        { header: "PAN", key: "pan", width: 14 },
        { header: "Base Amount", key: "baseAmount", width: 14, numFmt: "#,##0.00" },
        { header: "Rate %", key: "ratePercent", width: 10 },
        { header: "TDS Deducted", key: "tdsAmount", width: 14, numFmt: "#,##0.00" },
        { header: "Status", key: "depositStatus", width: 14 },
      ],
      dataset.tdsDeductions,
    );
  }

  // 8. Daybook / Journals
  if (dataset.journals.length) {
    const daybookFlat = [];
    for (const j of dataset.journals) {
      for (const l of j.lines || []) {
        daybookFlat.push({
          journalNumber: j.journalNumber,
          postingDate: j.postingDate,
          sourceType: j.sourceType,
          sourceNumber: j.sourceNumber,
          ledgerCode: l.ledgerCode,
          ledgerName: l.ledgerName,
          debit: l.debit,
          credit: l.credit,
          narration: l.narration || j.narration,
        });
      }
    }
    styleSheet(
      wb.addWorksheet("Daybook_Journals"),
      [
        { header: "Journal No", key: "journalNumber", width: 16 },
        { header: "Date", key: "postingDate", width: 13 },
        { header: "Voucher Type", key: "sourceType", width: 18 },
        { header: "Ref No", key: "sourceNumber", width: 16 },
        { header: "Ledger Code", key: "ledgerCode", width: 14 },
        { header: "Ledger Name", key: "ledgerName", width: 26 },
        { header: "Debit", key: "debit", width: 14, numFmt: "#,##0.00" },
        { header: "Credit", key: "credit", width: 14, numFmt: "#,##0.00" },
        { header: "Narration", key: "narration", width: 32 },
      ],
      daybookFlat,
    );
  }

  // 9. Trial Balance
  if (dataset.trialBalance?.rows?.length) {
    styleSheet(
      wb.addWorksheet("Trial_Balance"),
      [
        { header: "Code", key: "code", width: 14 },
        { header: "Ledger Name", key: "name", width: 28 },
        { header: "Group", key: "groupName", width: 22 },
        { header: "Nature", key: "nature", width: 12 },
        { header: "Debit (INR)", key: "debit", width: 15, numFmt: "#,##0.00" },
        { header: "Credit (INR)", key: "credit", width: 15, numFmt: "#,##0.00" },
      ],
      dataset.trialBalance.rows,
    );
  }

  // 10. Profit & Loss
  if (dataset.profitLoss?.rows?.length) {
    styleSheet(
      wb.addWorksheet("Profit_and_Loss"),
      [
        { header: "Section", key: "section", width: 18 },
        { header: "Group", key: "groupName", width: 22 },
        { header: "Ledger Code", key: "code", width: 14 },
        { header: "Ledger Name", key: "name", width: 28 },
        { header: "Nature", key: "nature", width: 12 },
        { header: "Amount (INR)", key: "amount", width: 16, numFmt: "#,##0.00" },
      ],
      dataset.profitLoss.rows,
    );
  }

  // 11. Balance Sheet
  if (dataset.balanceSheet) {
    const bsRows = [
      ...(dataset.balanceSheet.assets || []).map((r) => ({ side: "ASSET", ...r })),
      ...(dataset.balanceSheet.liabilities || []).map((r) => ({ side: "LIABILITY", ...r })),
      ...(dataset.balanceSheet.equity || []).map((r) => ({ side: "EQUITY", ...r })),
    ];
    if (bsRows.length) {
      styleSheet(
        wb.addWorksheet("Balance_Sheet"),
        [
          { header: "Side", key: "side", width: 14 },
          { header: "Group", key: "groupName", width: 22 },
          { header: "Ledger Code", key: "code", width: 14 },
          { header: "Ledger Name", key: "name", width: 28 },
          { header: "Amount (INR)", key: "amount", width: 16, numFmt: "#,##0.00" },
        ],
        bsRows,
      );
    }
  }

  // 12. Receipts & Payments
  if (dataset.bankCash.receipts.length || dataset.bankCash.payments.length) {
    const rpRows = [
      ...dataset.bankCash.receipts.map((r) => ({
        type: "RECEIPT",
        number: r.receiptNumber,
        date: r.receiptDate,
        party: r.customerName,
        method: r.method,
        account: r.ledgerName,
        amount: r.amount,
        referenceNumber: r.referenceNumber,
      })),
      ...dataset.bankCash.payments.map((p) => ({
        type: "PAYMENT",
        number: p.paymentNumber,
        date: p.paymentDate,
        party: p.supplierName,
        method: p.method,
        account: p.ledgerName,
        amount: p.amount,
        referenceNumber: p.referenceNumber,
      })),
    ];
    styleSheet(
      wb.addWorksheet("Receipts_Payments"),
      [
        { header: "Type", key: "type", width: 12 },
        { header: "Voucher No", key: "number", width: 18 },
        { header: "Date", key: "date", width: 13 },
        { header: "Party", key: "party", width: 24 },
        { header: "Mode", key: "method", width: 15 },
        { header: "Bank / Cash Ledger", key: "account", width: 24 },
        { header: "Amount", key: "amount", width: 14, numFmt: "#,##0.00" },
        { header: "Ref No", key: "referenceNumber", width: 18 },
      ],
      rpRows,
    );
  }

  const arr = await wb.xlsx.writeBuffer();
  return Buffer.from(arr);
};

const TALLY_VOUCHER_TYPE_MAP = {
  SALES_INVOICE: "Sales",
  PURCHASE_BILL: "Purchase",
  CUSTOMER_RECEIPT: "Receipt",
  SUPPLIER_PAYMENT: "Payment",
  SALES_RETURN: "Credit Note",
  CREDIT_NOTE: "Credit Note",
  PURCHASE_RETURN: "Debit Note",
  DEBIT_NOTE: "Debit Note",
  MANUAL_JOURNAL: "Journal",
  EXPENSE: "Journal",
};

const buildTallyXml = (dataset) => {
  const coName = dataset.company?.name || "TrueBill Business";
  const tallyDate = (iso) => String(iso || "").replace(/-/g, "");
  const uniqueLedgers = new Set();

  for (const j of dataset.journals || []) {
    for (const l of j.lines || []) {
      if (l.ledgerName) uniqueLedgers.add(l.ledgerName);
    }
  }

  const ledgerMessages = [...uniqueLedgers].map(
    (name) => `
    <TALLYMESSAGE xmlns:UDF="TallyUDF">
      <LEDGER NAME="${xmlEscape(name)}" ACTION="Create">
        <NAME.LIST><NAME>${xmlEscape(name)}</NAME></NAME.LIST>
        <PARENT>Suspense A/c</PARENT>
      </LEDGER>
    </TALLYMESSAGE>`,
  );

  const voucherMessages = (dataset.journals || []).map((j) => {
    const vType = TALLY_VOUCHER_TYPE_MAP[j.sourceType] || "Journal";
    const dt = tallyDate(j.postingDate);
    const ledgerEntries = (j.lines || []).map((l) => {
      const isDebit = Number(l.debit || 0) > 0;
      const amt = isDebit ? -Math.abs(Number(l.debit || 0)) : Math.abs(Number(l.credit || 0));
      return `
        <ALLLEDGERENTRIES.LIST>
          <LEDGERNAME>${xmlEscape(l.ledgerName)}</LEDGERNAME>
          <ISDEEMEDPOSITIVE>${isDebit ? "Yes" : "No"}</ISDEEMEDPOSITIVE>
          <AMOUNT>${amt.toFixed(2)}</AMOUNT>
        </ALLLEDGERENTRIES.LIST>`;
    });

    return `
    <TALLYMESSAGE xmlns:UDF="TallyUDF">
      <VOUCHER VCHTYPE="${xmlEscape(vType)}" ACTION="Create">
        <DATE>${dt}</DATE>
        <VOUCHERTYPENAME>${xmlEscape(vType)}</VOUCHERTYPENAME>
        <VOUCHERNUMBER>${xmlEscape(j.sourceNumber || j.journalNumber)}</VOUCHERNUMBER>
        <NARRATION>${xmlEscape(j.narration || j.journalNumber)}</NARRATION>
        ${ledgerEntries.join("")}
      </VOUCHER>
    </TALLYMESSAGE>`;
  });

  return `<?xml version="1.0" encoding="UTF-8"?>
<ENVELOPE>
  <HEADER>
    <TALLYREQUEST>Import Data</TALLYREQUEST>
  </HEADER>
  <BODY>
    <IMPORTDATA>
      <REQUESTDESC>
        <REPORTNAME>Vouchers</REPORTNAME>
        <STATICVARIABLES>
          <SVCURRENTCOMPANY>${xmlEscape(coName)}</SVCURRENTCOMPANY>
        </STATICVARIABLES>
      </REQUESTDESC>
      <REQUESTDATA>
        ${ledgerMessages.join("")}
        ${voucherMessages.join("")}
      </REQUESTDATA>
    </IMPORTDATA>
  </BODY>
</ENVELOPE>
`;
};

const buildCaZipBundleBuffer = async (dataset) => {
  const xlsxBuf = await buildExcelWorkbookBuffer(dataset);
  const tallyXml = buildTallyXml(dataset);

  const entries = [
    {
      name: `TrueBill_CA_Workbook_${dataset.period.fromDate}_to_${dataset.period.toDate}.xlsx`,
      data: xlsxBuf,
    },
    {
      name: `TallyPrime_Import_${dataset.period.fromDate}_to_${dataset.period.toDate}.xml`,
      data: Buffer.from(tallyXml, "utf8"),
    },
    {
      name: `README_Summary.txt`,
      data: [
        `TrueBill ERP — CA Accounting & GST Pack`,
        `Company: ${dataset.company?.name || "-"}`,
        `GSTIN: ${dataset.company?.gstin || "-"} | PAN: ${dataset.company?.pan || "-"}`,
        `Period: ${dataset.period.fromDate} to ${dataset.period.toDate}`,
        `Generated At: ${new Date().toISOString()}`,
        ``,
        `Overview:`,
        `- Sales Invoices: ${dataset.overview.salesCount} | INR ${dataset.overview.salesTotal}`,
        `- Purchase Bills: ${dataset.overview.purchaseCount} | INR ${dataset.overview.purchaseTotal}`,
        `- Expenses (Approved): ${dataset.overview.expenseCount} | INR ${dataset.overview.expenseTotal}`,
        `- Estimated Net GST: INR ${dataset.overview.netGstPayable}`,
        `- Daybook Journals Included: ${dataset.overview.journalCount}`,
      ].join("\r\n"),
    },
  ];

  if (dataset.gstr1Portal) {
    entries.push({
      name: `GSTR1_Portal_${dataset.period.fromDate.slice(0, 7)}.json`,
      data: JSON.stringify(dataset.gstr1Portal, null, 2),
    });
  } else if (dataset.gstr1) {
    entries.push({
      name: `GSTR1_Report_${dataset.period.fromDate}_to_${dataset.period.toDate}.json`,
      data: JSON.stringify(dataset.gstr1, null, 2),
    });
  }

  if (dataset.gstr3b) {
    entries.push({
      name: `GSTR3B_Summary_${dataset.period.fromDate}_to_${dataset.period.toDate}.json`,
      data: JSON.stringify(dataset.gstr3b, null, 2),
    });
  }

  if (dataset.salesInvoices.length) {
    entries.push({
      name: "csv/Sales_Invoices.csv",
      data: toCsv(
        [
          { header: "Invoice No", key: "invoiceNumber" },
          { header: "Date", key: "invoiceDate" },
          { header: "Customer", key: "customerName" },
          { header: "GSTIN", key: "customerGstNo" },
          { header: "Taxable", key: "taxableAmount" },
          { header: "CGST", key: "cgstAmount" },
          { header: "SGST", key: "sgstAmount" },
          { header: "IGST", key: "igstAmount" },
          { header: "Total", key: "totalAmount" },
          { header: "Status", key: "status" },
        ],
        dataset.salesInvoices,
      ),
    });
  }

  if (dataset.purchaseBills.length) {
    entries.push({
      name: "csv/Purchase_Bills.csv",
      data: toCsv(
        [
          { header: "Bill No", key: "billNumber" },
          { header: "Supplier Invoice No", key: "supplierInvoiceNumber" },
          { header: "Date", key: "billDate" },
          { header: "Supplier", key: "supplierName" },
          { header: "GSTIN", key: "supplierGstNo" },
          { header: "Taxable", key: "taxableAmount" },
          { header: "CGST", key: "cgstAmount" },
          { header: "SGST", key: "sgstAmount" },
          { header: "IGST", key: "igstAmount" },
          { header: "Total", key: "totalAmount" },
        ],
        dataset.purchaseBills,
      ),
    });
  }

  if (dataset.expenses.length) {
    entries.push({
      name: "csv/Expenses.csv",
      data: toCsv(
        [
          { header: "Expense No", key: "expenseNumber" },
          { header: "Date", key: "expenseDate" },
          { header: "Payee", key: "payee" },
          { header: "Status", key: "status" },
          { header: "Taxable", key: "taxableTotal" },
          { header: "Tax", key: "taxTotal" },
          { header: "Total", key: "totalAmount" },
        ],
        dataset.expenses,
      ),
    });
  }

  return buildZipBuffer(entries);
};

const exportCaArtifact = async ({ dataset, format = "ZIP" }) => {
  const fmt = String(format || "ZIP").toUpperCase();
  const baseName = `TrueBill_CA_${dataset.period.fromDate}_to_${dataset.period.toDate}`;

  if (fmt === "EXCEL" || fmt === "XLSX") {
    const buffer = await buildExcelWorkbookBuffer(dataset);
    return {
      buffer,
      fileName: `${baseName}.xlsx`,
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      format: "EXCEL",
    };
  }

  if (fmt === "TALLY_XML" || fmt === "XML") {
    const xml = buildTallyXml(dataset);
    return {
      buffer: Buffer.from(xml, "utf8"),
      fileName: `${baseName}_Tally.xml`,
      mimeType: "application/xml; charset=utf-8",
      format: "TALLY_XML",
    };
  }

  if (fmt === "GSTR1_JSON" || fmt === "JSON") {
    const jsonPayload = dataset.gstr1Portal || dataset.gstr1 || { period: dataset.period };
    return {
      buffer: Buffer.from(JSON.stringify(jsonPayload, null, 2), "utf8"),
      fileName: `${baseName}_GSTR1.json`,
      mimeType: "application/json; charset=utf-8",
      format: "GSTR1_JSON",
    };
  }

  const zipBuf = await buildCaZipBundleBuffer(dataset);
  return {
    buffer: zipBuf,
    fileName: `${baseName}.zip`,
    mimeType: "application/zip",
    format: "ZIP",
  };
};

module.exports = {
  buildExcelWorkbookBuffer,
  buildTallyXml,
  buildCaZipBundleBuffer,
  exportCaArtifact,
};
