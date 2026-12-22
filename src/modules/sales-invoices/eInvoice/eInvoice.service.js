const mongoose = require("mongoose");
const { getTenantAccountingModels } = require("../../../tenancy/tenantAccountingModels");
const { getReadyTenantConnection } = require("../../../tenancy/tenantConnectionManager");
const { generateIrnViaGsp } = require("../../../services/documents/gspGateway.service");

const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const IRN_REGEX = /^[a-fA-F0-9]{64}$/;

const createError = (message, statusCode = 400) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
};

const normalizeCode = (v) => String(v ?? "").trim().toUpperCase();
const rupees = (paise) => Number(((Number(paise) || 0) / 100).toFixed(2));

const formatNicDate = (value) => {
  const d = new Date(value || Date.now());
  if (Number.isNaN(d.getTime())) return "";
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const yyyy = d.getUTCFullYear();
  return `${dd}/${mm}/${yyyy}`;
};

const resolveInvoice = async ({ tenant, invoiceNumber, session = null }) => {
  const tenantId = tenant?._id ?? tenant?.id;
  if (!mongoose.isObjectIdOrHexString(tenantId)) {
    throw createError("Resolved tenant context is required", 500);
  }
  const connection = getReadyTenantConnection(tenant);
  const models = getTenantAccountingModels(connection);
  const query = models.SalesInvoice.findOne({
    tenantId,
    invoiceNumber: normalizeCode(invoiceNumber),
    isDeleted: false,
  });
  if (session) query.session(session);
  const invoice = await query;
  if (!invoice) throw createError("Sales invoice not found", 404);
  if (invoice.status !== "POSTED") {
    throw createError("Post the sales invoice before generating an E-Invoice", 409);
  }
  return { invoice, models, connection, tenantId };
};

const exportNicJson = async ({ tenant, invoiceNumber }) => {
  const { invoice, models, tenantId } = await resolveInvoice({ tenant, invoiceNumber });

  const customer = await models.Customer.findOne({
    _id: invoice.customerId,
    tenantId,
  })
    .select("customerName gstNo billingAddress city state pincode phone email")
    .lean();

  const taxConfig = models.TaxConfiguration
    ? await models.TaxConfiguration.findOne({ tenantId }).lean()
    : null;

  const sellerGstin = normalizeCode(tenant.gstNo || tenant.gstin || taxConfig?.gstin || "");
  const sellerState = (sellerGstin.slice(0, 2) || "29").padStart(2, "0");
  const buyerGstin = normalizeCode(invoice.customerGstNo || customer?.gstNo || "URP");
  const buyerState = GSTIN_REGEX.test(buyerGstin) ? buyerGstin.slice(0, 2) : sellerState;

  const payload = [
    {
      Version: "1.1",
      TranDtls: {
        TaxSch: "GST",
        SupTyp: GSTIN_REGEX.test(buyerGstin) ? "B2B" : "B2C",
        RegRev: "N",
        IgstOnIntra: "N",
      },
      DocDtls: {
        Typ: "INV",
        No: invoice.invoiceNumber,
        Dt: formatNicDate(invoice.invoiceDate),
      },
      SellerDtls: {
        Gstin: sellerGstin || "URP",
        LglNm: tenant.businessName || tenant.name || "Seller",
        TrdNm: tenant.businessName || tenant.name || "Seller",
        Addr1: tenant.address || "Main Office",
        Loc: tenant.city || "Bengaluru",
        Pin: Number(String(tenant.pincode || "560001").replace(/\D/g, "").slice(0, 6)) || 560001,
        Stcd: sellerState,
      },
      BuyerDtls: {
        Gstin: buyerGstin,
        LglNm: invoice.customerName,
        Pos: buyerState,
        Addr1: customer?.billingAddress || invoice.billingAddress || "Customer Address",
        Loc: customer?.city || "City",
        Pin: Number(String(customer?.pincode || "560001").replace(/\D/g, "").slice(0, 6)) || 560001,
        Stcd: buyerState,
        Ph: invoice.customerPhone || customer?.phone || undefined,
      },
      ItemList: (invoice.items || []).map((item, idx) => ({
        SlNo: String(idx + 1),
        PrdDesc: item.productName,
        IsServc: item.productType === "SERVICE" ? "Y" : "N",
        HsnCd: String(item.hsnSacCode || (item.productType === "SERVICE" ? "9983" : "0000")),
        Qty: Number(item.quantity),
        Unit: String(item.unit || "NOS").toUpperCase().slice(0, 8),
        UnitPrice: rupees(item.unitRatePaise),
        TotAmt: rupees(item.grossAmountPaise),
        Discount: rupees(item.discountAmountPaise),
        AssAmt: rupees(item.taxableAmountPaise),
        GstRt: Number(item.gstRate || 0),
        IgstAmt: rupees(item.igstAmountPaise),
        CgstAmt: rupees(item.cgstAmountPaise),
        SgstAmt: rupees(item.sgstAmountPaise),
        TotItemVal: rupees(item.totalAmountPaise),
      })),
      ValDtls: {
        AssVal: rupees(invoice.taxableAmountPaise),
        CgstVal: rupees(invoice.cgstAmountPaise),
        SgstVal: rupees(invoice.sgstAmountPaise),
        IgstVal: rupees(invoice.igstAmountPaise),
        Discount: 0,
        TotInvVal: rupees(invoice.totalAmountPaise),
      },
    },
  ];

  return {
    fileName: `einvoice-${invoice.invoiceNumber}.json`,
    payload,
  };
};

const recordGenerated = async ({ tenant, userId, invoiceNumber, payload = {} }) => {
  const { invoice, models, connection, tenantId } = await resolveInvoice({
    tenant,
    invoiceNumber,
  });

  const irn = String(payload.irn || "").trim().toLowerCase();
  if (!IRN_REGEX.test(irn)) {
    throw createError("IRN must be a valid 64-character hexadecimal string");
  }
  const ackNumber = String(payload.ackNumber || "").trim();
  if (!ackNumber) {
    throw createError("Acknowledgement number is required");
  }

  const ackDate = payload.ackDate ? new Date(payload.ackDate) : new Date();
  if (Number.isNaN(ackDate.getTime())) {
    throw createError("Invalid ackDate");
  }

  const signedQrCode =
    String(payload.signedQrCode || "").trim() ||
    JSON.stringify({
      SellerGstin: tenant.gstNo || tenant.gstin || "",
      BuyerGstin: invoice.customerGstNo || "URP",
      DocNo: invoice.invoiceNumber,
      DocDt: formatNicDate(invoice.invoiceDate),
      TotInvVal: rupees(invoice.totalAmountPaise),
      Irn: irn,
      AckNo: ackNumber,
    });

  const session = await connection.startSession();
  try {
    await session.withTransaction(async () => {
      const oldData = invoice.toObject();
      invoice.eInvoice = {
        ...(invoice.eInvoice?.toObject?.() || invoice.eInvoice || {}),
        status: "GENERATED",
        source: payload.source === "GSP" ? "GSP" : "MANUAL",
        irn,
        ackNumber,
        ackDate,
        signedQrCode,
        cancelReason: null,
        cancelRemarks: null,
        generatedAt: new Date(),
        cancelledAt: null,
        history: [
          ...((invoice.eInvoice && invoice.eInvoice.history) || []),
          {
            type: "GENERATED",
            at: new Date(),
            by: userId,
            data: { irn, ackNumber, ackDate },
          },
        ],
      };
      invoice.updatedBy = userId;
      await invoice.save({ session });

      await models.AuditLog.create(
        [
          {
            tenantId,
            userId,
            action: "UPDATE",
            module: "SALES_INVOICE",
            documentId: invoice._id,
            oldData,
            newData: invoice.toObject(),
          },
        ],
        { session },
      );
    });
  } finally {
    await session.endSession();
  }

  return invoice.toObject();
};

const cancelEInvoice = async ({ tenant, userId, invoiceNumber, payload = {} }) => {
  const { invoice, models, connection, tenantId } = await resolveInvoice({
    tenant,
    invoiceNumber,
  });

  if (invoice.eInvoice?.status !== "GENERATED") {
    throw createError("Only a generated E-Invoice can be cancelled", 409);
  }

  const reason = String(payload.reason || "DATA_ENTRY_MISTAKE").trim();
  const remarks = String(payload.remarks || "").trim() || null;

  const session = await connection.startSession();
  try {
    await session.withTransaction(async () => {
      const oldData = invoice.toObject();
      invoice.eInvoice.status = "CANCELLED";
      invoice.eInvoice.cancelReason = reason;
      invoice.eInvoice.cancelRemarks = remarks;
      invoice.eInvoice.cancelledAt = new Date();
      invoice.eInvoice.history = [
        ...(invoice.eInvoice.history || []),
        {
          type: "CANCELLED",
          at: new Date(),
          by: userId,
          data: { reason, remarks },
        },
      ];
      invoice.updatedBy = userId;
      await invoice.save({ session });

      await models.AuditLog.create(
        [
          {
            tenantId,
            userId,
            action: "UPDATE",
            module: "SALES_INVOICE",
            documentId: invoice._id,
            oldData,
            newData: invoice.toObject(),
          },
        ],
        { session },
      );
    });
  } finally {
    await session.endSession();
  }

  return invoice.toObject();
};

const generateViaGsp = async ({ tenant, userId, invoiceNumber }) => {
  const { invoice, models, tenantId } = await resolveInvoice({ tenant, invoiceNumber });
  if (invoice.eInvoice?.status === "GENERATED") {
    throw createError("An active E-Invoice IRN is already generated for this invoice", 409);
  }
  const { payload } = await exportNicJson({ tenant, invoiceNumber });
  const generated = await generateIrnViaGsp({
    tenant,
    models,
    tenantId,
    nicPayload: payload,
    invoice: invoice.toObject(),
  });
  return recordGenerated({
    tenant,
    userId,
    invoiceNumber,
    payload: {
      source: "GSP",
      irn: generated.irn,
      ackNumber: generated.ackNumber,
      ackDate: generated.ackDate,
      signedQrCode: generated.signedQrCode,
    },
  });
};

module.exports = {
  exportNicJson,
  recordGenerated,
  generateViaGsp,
  cancelEInvoice,
};
