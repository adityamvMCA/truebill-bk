// src/services/invoicePdf.js
const PDFDocument = require("pdfkit");

const { companyFrom } = require("./documents/company");

const COMPANY = (tenant) => {
  const c = companyFrom(tenant);
  return c.name || process.env.COMPANY_NAME || "TrustIQ";
};

/* ---------------- formatting ---------------- */

// pdfkit's built-in Helvetica has no rupee glyph, so "Rs." is used.
const inr = (paise) =>
  `Rs. ${(Number(paise || 0) / 100).toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

const num = (value) =>
  Number(value || 0).toLocaleString("en-IN", { maximumFractionDigits: 3 });

const fmtDate = (value) => {
  if (!value) return "N/A";
  const d = new Date(value);
  return Number.isNaN(d.getTime())
    ? "N/A"
    : d.toLocaleDateString("en-IN", {
        day: "2-digit",
        month: "short",
        year: "numeric",
      });
};

/* ---------------- layout constants (A4) ---------------- */

const MARGIN = 40;
const RIGHT = 555; // 595 - 40
const BOTTOM = 790;

const COLS = {
  no: { x: 40, w: 22, align: "left" },
  item: { x: 64, w: 168, align: "left" },
  hsn: { x: 234, w: 52, align: "left" },
  qty: { x: 288, w: 50, align: "right" },
  rate: { x: 340, w: 62, align: "right" },
  disc: { x: 404, w: 34, align: "right" },
  gst: { x: 440, w: 32, align: "right" },
  amount: { x: 474, w: 81, align: "right" },
};

/* ---------------- helpers ---------------- */

const toBuffer = (build) =>
  new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: MARGIN });
    const chunks = [];

    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    try {
      build(doc);
      doc.end();
    } catch (error) {
      reject(error);
    }
  });

const drawTableHeader = (doc, y) => {
  doc.rect(MARGIN, y, RIGHT - MARGIN, 20).fill("#f1f5f9");
  doc.fillColor("#0f172a").font("Helvetica-Bold").fontSize(8);

  const labels = [
    ["no", "#"],
    ["item", "Item"],
    ["hsn", "HSN/SAC"],
    ["qty", "Qty"],
    ["rate", "Rate"],
    ["disc", "Disc %"],
    ["gst", "GST %"],
    ["amount", "Amount"],
  ];

  for (const [key, label] of labels) {
    const col = COLS[key];
    doc.text(label, col.x, y + 6, { width: col.w, align: col.align });
  }

  doc.font("Helvetica").fillColor("#000000");
  return y + 26;
};

const ensureSpace = (doc, y, needed) => {
  if (y + needed <= BOTTOM) return y;
  doc.addPage();
  return MARGIN;
};

/* ---------------- invoice PDF ---------------- */

const DOC_TITLES = {
  invoice: "TAX INVOICE",
  eway: "E-WAY BILL",
  delivery: "DELIVERY NOTE",
  purchaseBill: "PURCHASE BILL",
  purchaseReturn: "DEBIT NOTE / PURCHASE RETURN",
  salesReturn: "CREDIT NOTE / SALES RETURN",
  goodsReceipt: "GOODS RECEIPT NOTE",
  salesOrder: "SALES ORDER",
  salesQuotation: "SALES QUOTATION",
  purchaseOrder: "PURCHASE ORDER",
  customerReceipt: "PAYMENT RECEIPT",
  supplierPayment: "PAYMENT VOUCHER",
  accountingNote: "CREDIT / DEBIT NOTE",
  expense: "EXPENSE VOUCHER",
  purchaseRequisition: "PURCHASE REQUISITION",
  purchaseRfq: "REQUEST FOR QUOTATION",
  supplierQuotation: "SUPPLIER QUOTATION",
};

const buildInvoicePdf = (invoice, tenant = null) =>
  toBuffer((doc) => {
    const items = Array.isArray(invoice.items)
      ? invoice.items
      : Array.isArray(invoice.lines)
        ? invoice.lines
        : Array.isArray(invoice.allocations)
          ? invoice.allocations
          : [];
    const co = companyFrom(tenant);
    const resolvedType =
      invoice.resolvedDocType || (invoice.isPurchaseBill ? "purchaseBill" : "invoice");
    const title =
      invoice.noteType === "CREDIT_NOTE"
        ? "CREDIT NOTE"
        : invoice.noteType === "DEBIT_NOTE"
          ? "DEBIT NOTE"
          : DOC_TITLES[resolvedType] || "DOCUMENT";

    const docNumber =
      invoice.resolvedRef ||
      invoice.invoiceNumber ||
      invoice.billNumber ||
      invoice.deliveryNoteNumber ||
      invoice.orderNumber ||
      invoice.quotationNumber ||
      invoice.returnNumber ||
      invoice.receiptNumber ||
      invoice.paymentNumber ||
      invoice.noteNumber ||
      invoice.expenseNumber ||
      invoice.rfqNumber ||
      invoice.requisitionNumber ||
      "N/A";
    const docDate =
      invoice.invoiceDate ||
      invoice.billDate ||
      invoice.deliveryDate ||
      invoice.orderDate ||
      invoice.quotationDate ||
      invoice.returnDate ||
      invoice.receiptDate ||
      invoice.paymentDate ||
      invoice.noteDate ||
      invoice.expenseDate ||
      invoice.rfqDate ||
      invoice.requisitionDate ||
      invoice.createdAt;
    const dueOrValid =
      invoice.dueDate || invoice.expectedDeliveryDate || invoice.validUntil || invoice.quotationDueDate;
    const partyLabel = ["purchaseBill", "purchaseOrder", "purchaseReturn", "goodsReceipt", "supplierPayment", "supplierQuotation"].includes(resolvedType)
      ? "SUPPLIER"
      : resolvedType === "expense"
        ? "PAYEE / SUPPLIER"
        : resolvedType === "purchaseRequisition" || resolvedType === "purchaseRfq"
          ? "DEPARTMENT / DETAILS"
          : "PARTY / BILL TO";
    const partyName =
      invoice.customerName ||
      invoice.supplierName ||
      invoice.partyName ||
      invoice.payeeName ||
      invoice.department ||
      "Party";
    const partyCode = invoice.customerCode || invoice.supplierCode || "";
    const partyGstin = invoice.customerGstNo || invoice.supplierGstNo || invoice.partyGstin || "";
    const partyAddress =
      invoice.shippingAddress ||
      invoice.billingAddress ||
      invoice.supplierAddress ||
      invoice.deliveryAddress ||
      invoice.partyAddress ||
      "";

    /* ----- header ----- */
    doc
      .font("Helvetica-Bold")
      .fontSize(20)
      .fillColor("#0f172a")
      .text(COMPANY(tenant), MARGIN, MARGIN, { width: 320 });

    doc
      .font("Helvetica-Bold")
      .fontSize(16)
      .text(title, MARGIN, MARGIN, {
        width: RIGHT - MARGIN,
        align: "right",
      });

    const coSub = [
      co.address ? String(co.address).replace(/\n/g, ", ") : "",
      [co.phone ? `Ph: ${co.phone}` : "", co.email || ""].filter(Boolean).join(" | "),
      co.gstin ? `GSTIN: ${co.gstin}` : "",
    ].filter(Boolean);

    let lineY = 72;
    if (coSub.length) {
      doc.font("Helvetica").fontSize(8.5).fillColor("#475569");
      doc.text(coSub.join("\n"), MARGIN, 64, { width: 320 });
      lineY = Math.max(76, doc.y + 8);
    }

    doc
      .moveTo(MARGIN, lineY)
      .lineTo(RIGHT, lineY)
      .strokeColor("#cbd5e1")
      .lineWidth(1)
      .stroke();

    /* ----- invoice meta + bill to ----- */
    let y = lineY + 12;

    doc.font("Helvetica-Bold").fontSize(9).fillColor("#64748b");
    doc.text(partyLabel, MARGIN, y);
    doc.text("DOCUMENT DETAILS", 340, y);

    y += 14;

    doc.font("Helvetica-Bold").fontSize(11).fillColor("#0f172a");
    doc.text(partyName, MARGIN, y, { width: 270 });

    doc.font("Helvetica").fontSize(9).fillColor("#334155");

    let leftY = doc.y + 2;
    if (partyCode) {
      doc.text(`Code: ${partyCode}`, MARGIN, leftY, { width: 270 });
      leftY = doc.y;
    }

    if (partyGstin) {
      doc.text(`GSTIN: ${partyGstin}`, MARGIN, leftY, { width: 270 });
      leftY = doc.y;
    }

    if (partyAddress) {
      doc.text(String(partyAddress), MARGIN, leftY, { width: 270 });
      leftY = doc.y;
    }

    const meta = [
      ["Document No", docNumber],
      ["Date", fmtDate(docDate)],
      ...(dueOrValid ? [["Due / Expected", fmtDate(dueOrValid)]] : []),
      ...(invoice.paymentTerms ? [["Payment Terms", invoice.paymentTerms]] : []),
      ...(invoice.receiptMethod || invoice.paymentMethod
        ? [["Method", invoice.receiptMethod || invoice.paymentMethod]]
        : []),
      ...(invoice.referenceNumber ? [["Ref No", invoice.referenceNumber]] : []),
      ["Status", invoice.status || "N/A"],
    ];

    let metaY = y;
    for (const [label, value] of meta) {
      doc.font("Helvetica").fontSize(9).fillColor("#64748b");
      doc.text(label, 340, metaY, { width: 90 });
      doc.font("Helvetica-Bold").fillColor("#0f172a");
      doc.text(String(value ?? "N/A"), 432, metaY, {
        width: RIGHT - 432,
        align: "right",
      });
      metaY += 14;
    }

    y = Math.max(leftY, metaY) + 16;

    /* ----- items table ----- */
    y = drawTableHeader(doc, y);

    doc.fontSize(8.5);

    items.forEach((item, index) => {
      const name =
        item.productName ||
        item.name ||
        item.description ||
        item.ledgerName ||
        (item.invoiceNumber ? `Against Invoice ${item.invoiceNumber}` : "") ||
        (item.billNumber ? `Against Bill ${item.billNumber}` : "") ||
        "Item";
      const spec = item.specification || (item.description && item.name ? item.description : "");
      const itemText = spec ? `${name}\n${spec}` : name;
      const qtyVal = item.quantity ?? item.qty ?? item.receivedQty ?? 1;
      const rateVal =
        item.unitRatePaise ??
        item.estimatedUnitRatePaise ??
        item.taxablePaise ??
        item.amountPaise ??
        0;
      const lineTotal =
        item.totalAmountPaise ?? item.lineTotalPaise ?? item.totalPaise ?? item.amountPaise ?? 0;
      const gstVal = item.gstRate ?? item.taxPercent ?? 0;
      const hsnVal = item.hsnSacCode || item.hsnSac || item.hsn || "-";

      doc.font("Helvetica");
      const rowHeight = Math.max(
        16,
        doc.heightOfString(itemText, { width: COLS.item.w }) + 6,
      );

      if (y + rowHeight > BOTTOM) {
        doc.addPage();
        y = drawTableHeader(doc, MARGIN);
        doc.fontSize(8.5);
      }

      doc.fillColor("#0f172a").font("Helvetica");
      doc.text(String(index + 1), COLS.no.x, y, {
        width: COLS.no.w,
        align: COLS.no.align,
      });
      doc.text(itemText, COLS.item.x, y, { width: COLS.item.w });
      doc.text(hsnVal, COLS.hsn.x, y, { width: COLS.hsn.w });
      doc.text(`${num(qtyVal)} ${item.unit || ""}`.trim(), COLS.qty.x, y, {
        width: COLS.qty.w,
        align: "right",
      });
      doc.text(inr(rateVal).replace("Rs. ", ""), COLS.rate.x, y, {
        width: COLS.rate.w,
        align: "right",
      });
      doc.text(num(item.discountPercent || 0), COLS.disc.x, y, {
        width: COLS.disc.w,
        align: "right",
      });
      doc.text(num(gstVal), COLS.gst.x, y, {
        width: COLS.gst.w,
        align: "right",
      });
      doc.text(inr(lineTotal).replace("Rs. ", ""), COLS.amount.x, y, {
        width: COLS.amount.w,
        align: "right",
      });

      y += rowHeight;

      doc
        .moveTo(MARGIN, y - 2)
        .lineTo(RIGHT, y - 2)
        .strokeColor("#e2e8f0")
        .lineWidth(0.5)
        .stroke();
    });

    /* ----- totals ----- */
    y = ensureSpace(doc, y + 10, 140);

    const taxableVal = invoice.taxableAmountPaise ?? invoice.totalTaxablePaise ?? invoice.taxableTotalPaise ?? 0;
    const cgstVal = invoice.cgstAmountPaise ?? invoice.totalCgstPaise ?? 0;
    const sgstVal = invoice.sgstAmountPaise ?? invoice.totalSgstPaise ?? 0;
    const igstVal = invoice.igstAmountPaise ?? invoice.totalIgstPaise ?? 0;
    const grandTotalVal =
      invoice.totalAmountPaise ?? invoice.amountPaise ?? invoice.taxableAmountPaise ?? 0;

    const totals = [];
    if (Number(invoice.grossAmountPaise) > 0) totals.push(["Gross Amount", invoice.grossAmountPaise]);
    if (Number(invoice.discountAmountPaise) > 0) totals.push(["Discount", invoice.discountAmountPaise]);
    if (Number(taxableVal) > 0) totals.push(["Taxable Amount", taxableVal]);
    if (Number(cgstVal) > 0) totals.push(["CGST", cgstVal]);
    if (Number(sgstVal) > 0) totals.push(["SGST", sgstVal]);
    if (Number(igstVal) > 0) totals.push(["IGST", igstVal]);
    if (Number(invoice.taxTotalPaise) > 0 && !cgstVal && !sgstVal && !igstVal) {
      totals.push(["Tax / GST", invoice.taxTotalPaise]);
    }

    doc.fontSize(9);

    for (const [label, value] of totals) {
      doc.font("Helvetica").fillColor("#475569");
      doc.text(label, 340, y, { width: 130 });
      doc.fillColor("#0f172a");
      doc.text(inr(value), 440, y, { width: RIGHT - 440, align: "right" });
      y += 14;
    }

    doc.rect(340, y + 2, RIGHT - 340, 22).fill("#0f172a");
    doc.font("Helvetica-Bold").fontSize(10).fillColor("#ffffff");
    doc.text("Total", 348, y + 8, { width: 100 });
    doc.text(inr(grandTotalVal), 440, y + 8, {
      width: RIGHT - 448,
      align: "right",
    });
    y += 32;

    if (
      ["invoice", "purchaseBill"].includes(resolvedType) &&
      invoice.status === "POSTED" &&
      invoice.paidAmountPaise !== undefined
    ) {
      doc.font("Helvetica").fontSize(9).fillColor("#475569");
      doc.text("Paid", 340, y, { width: 130 });
      doc.fillColor("#0f172a");
      doc.text(inr(invoice.paidAmountPaise), 440, y, {
        width: RIGHT - 440,
        align: "right",
      });
      y += 14;

      doc.font("Helvetica-Bold").fillColor("#b91c1c");
      doc.text("Balance Due", 340, y, { width: 130 });
      doc.text(inr(invoice.outstandingAmountPaise), 440, y, {
        width: RIGHT - 440,
        align: "right",
      });
      y += 18;
    }

    /* ----- notes / terms ----- */
    const blocks = [
      ["Notes", invoice.notes],
      ["Delivery Terms", invoice.deliveryTerms],
      ["Terms & Conditions", invoice.termsAndConditions],
    ].filter(([, text]) => text);

    for (const [title, text] of blocks) {
      const height = doc.heightOfString(String(text), {
        width: RIGHT - MARGIN,
      });

      y = ensureSpace(doc, y + 8, height + 24);

      doc.font("Helvetica-Bold").fontSize(9).fillColor("#0f172a");
      doc.text(title, MARGIN, y);
      doc.font("Helvetica").fontSize(8.5).fillColor("#475569");
      doc.text(String(text), MARGIN, doc.y + 2, { width: RIGHT - MARGIN });
      y = doc.y + 6;
    }

    /* ----- footer ----- */
    y = ensureSpace(doc, y + 16, 30);
    doc.font("Helvetica").fontSize(8).fillColor("#94a3b8");
    doc.text(
      "This is a computer-generated invoice and does not require a signature.",
      MARGIN,
      y,
      { width: RIGHT - MARGIN, align: "center" },
    );
  });

/* ---------------- sample PDF (WhatsApp template header example) ---------------- */

const buildSamplePdf = () =>
  toBuffer((doc) => {
    doc
      .font("Helvetica-Bold")
      .fontSize(22)
      .fillColor("#0f172a")
      .text(COMPANY(), MARGIN, MARGIN);

    doc.moveDown(1);
    doc.fontSize(16).text("Sample Invoice");

    doc.moveDown(1);
    doc.font("Helvetica").fontSize(11).fillColor("#334155");
    doc.text("Invoice No: SI001");
    doc.text("Customer: Sample Customer");
    doc.text("Date: 01 Jan 2026");
    doc.text("Total: Rs. 1,000.00");

    doc.moveDown(2);
    doc
      .fontSize(9)
      .fillColor("#94a3b8")
      .text("This is a sample document used for template approval.");
  });

module.exports = { buildInvoicePdf, buildSamplePdf };