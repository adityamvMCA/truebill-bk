const salesInvoiceService = require("./salesInvoice.service");
const counterShiftService = require("./counter-shift/counterShift.service");
const { queueDocumentShare } = require("../../services/documents/documentShare.service");

const getRequestContext = (req) => ({
  tenant: req.tenant,
  userId: req.user.userId,
  ipAddress: req.ip,
});

const getInvoiceNumber = (req) =>
  req.validatedParams?.invoiceNumber || req.params.invoiceNumber;

// const createSalesInvoice = async (req, res, next) => {
//   try {
//     const invoice = await salesInvoiceService.createSalesInvoice({
//       ...getRequestContext(req),
//       payload: req.body,
//     });

//     return res.status(201).json({
//       success: true,
//       message:
//         invoice.status === "POSTED"
//           ? "Sales invoice created and posted successfully"
//           : "Sales invoice draft created successfully",
//       invoice,
//     });
//   } catch (error) {
//     next(error);
//   }
// };
const createSalesInvoice = async (req, res, next) => {
  try {
    const invoice = await salesInvoiceService.createSalesInvoice({
      ...getRequestContext(req),
      payload: req.body,
    });

    // After commit, off the request path
    queueDocumentShare({
      tenant: req.tenant,
      userId: req.user.userId,
      docType: "invoice",
      ref: invoice.invoiceNumber,
      isAuto: true,
    });

    return res.status(201).json({
      success: true,
      message:
        invoice.status === "POSTED"
          ? "Sales invoice created and posted successfully"
          : "Sales invoice draft created successfully",
      invoice,
    });
  } catch (error) {
    next(error);
  }
};
const createQuickBill = async (req, res, next) => {
  try {
    const result = await salesInvoiceService.createQuickBill({
      ...getRequestContext(req),
      payload: req.body,
    });

    if (result?.invoice?.invoiceNumber) {
      queueDocumentShare({
        tenant: req.tenant,
        userId: req.user.userId,
        docType: "invoice",
        ref: result.invoice.invoiceNumber,
        isAuto: true,
      });
    }

    return res.status(201).json({
      success: true,
      message: result.receipt
        ? "Quick bill created, posted, and payment recorded"
        : "Quick bill sales invoice created and posted",
      invoice: result.invoice,
      customer: result.customer,
      customerCreated: result.customerCreated,
      receipt: result.receipt || null,
      receipts: result.receipts || [],
      receiptWarning: result.receiptWarning || null,
    });
  } catch (error) {
    next(error);
  }
};

const getSalesInvoices = async (req, res, next) => {
  try {
    const result = await salesInvoiceService.getSalesInvoices({
      ...(req.validatedQuery || {}),
      tenant: req.tenant,
    });

    return res.status(200).json({
      success: true,
      data: result.data,
      pagination: result.pagination,
    });
  } catch (error) {
    next(error);
  }
};

const getSalesInvoiceByNumber = async (req, res, next) => {
  try {
    const invoice = await salesInvoiceService.getSalesInvoiceByNumber({
      tenant: req.tenant,
      invoiceNumber: getInvoiceNumber(req),
    });

    return res.status(200).json({
      success: true,
      invoice,
    });
  } catch (error) {
    next(error);
  }
};

const updateSalesInvoice = async (req, res, next) => {
  try {
    const invoice = await salesInvoiceService.updateSalesInvoice({
      ...getRequestContext(req),
      invoiceNumber: getInvoiceNumber(req),
      payload: req.body,
    });

    return res.status(200).json({
      success: true,
      message: "Sales invoice draft updated successfully",
      invoice,
    });
  } catch (error) {
    next(error);
  }
};

const postSalesInvoice = async (req, res, next) => {
  try {
    const invoice = await salesInvoiceService.postSalesInvoice({
      ...getRequestContext(req),
      invoiceNumber: getInvoiceNumber(req),
    });

    if (invoice?.invoiceNumber) {
      queueDocumentShare({
        tenant: req.tenant,
        userId: req.user.userId,
        docType: "invoice",
        ref: invoice.invoiceNumber,
        isAuto: true,
      });
    }

    return res.status(200).json({
      success: true,
      message: "Sales invoice posted successfully",
      invoice,
    });
  } catch (error) {
    next(error);
  }
};

const deleteSalesInvoice = async (req, res, next) => {
  try {
    await salesInvoiceService.deleteSalesInvoice({
      ...getRequestContext(req),
      invoiceNumber: getInvoiceNumber(req),
    });

    return res.status(200).json({
      success: true,
      message: "Sales invoice draft deleted successfully",
    });
  } catch (error) {
    next(error);
  }
};

const getCurrentShift = async (req, res, next) => {
  try {
    const data = await counterShiftService.getCurrentShift({
      tenant: req.tenant,
      userId: req.user.userId,
    });
    return res.status(200).json({ success: true, ...data });
  } catch (error) {
    next(error);
  }
};

const openShift = async (req, res, next) => {
  try {
    const shift = await counterShiftService.openShift({
      tenant: req.tenant,
      userId: req.user.userId,
      payload: req.body,
    });
    return res.status(201).json({ success: true, message: `Shift ${shift.shiftNumber} opened`, shift });
  } catch (error) {
    next(error);
  }
};

const closeShift = async (req, res, next) => {
  try {
    const shift = await counterShiftService.closeShift({
      tenant: req.tenant,
      userId: req.user.userId,
      shiftId: req.body?.shiftId,
      payload: req.body,
    });
    return res.status(200).json({ success: true, message: `Shift ${shift.shiftNumber} closed`, shift });
  } catch (error) {
    next(error);
  }
};

const listShifts = async (req, res, next) => {
  try {
    const result = await counterShiftService.listShifts({
      tenant: req.tenant,
      page: req.query.page,
      limit: req.query.limit,
    });
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  createSalesInvoice,
  createQuickBill,
  getSalesInvoices,
  getSalesInvoiceByNumber,
  updateSalesInvoice,
  postSalesInvoice,
  deleteSalesInvoice,
  getCurrentShift,
  openShift,
  closeShift,
  listShifts,
};