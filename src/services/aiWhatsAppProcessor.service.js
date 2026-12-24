const {
  getCustomerOutstanding,
  getCustomerOwnInvoices,
  getCustomerOwnReceipts,
  getSupplierOutstanding,
  getSupplierOwnBills,
  getSupplierOwnPayments,
  getCompanyBankDetails,
  getPublicProductCatalog,
  getCompanyInfo,
  getLowStockItems,
  getProductStock,
  getPartyDetails,
  calculateCashflow,
  getSalesSummary,
  getPurchaseSummary,
  getExpenseAndProfitSummary,
  getGstSummary,
  getBankSummary,
  getTopProducts,
  getDocumentLookup,
  getComprehensiveErpSnapshot,
} = require("./aiErpTools.service");
const {
  createPurchaseOrderAction,
  createSalesQuotationAction,
  createSalesOrderAction,
  createSalesInvoiceAction,
  createPurchaseBillAction,
  createCustomerReceiptAction,
  createSupplierPaymentAction,
  createExpenseAction,
  createCustomerAction,
  createSupplierAction,
  createProductAction,
  tryExecuteCreationCommand,
} = require("./aiErpActions.service");
const {
  identifyTenantByPhone,
  switchTenantForPhone,
  authenticate,
  logout,
} = require("./whatsappAuth.service");
const { callGraph, normalizePhone } = require("./whatsapp.service");
const MessagingSettings = require("../models/MessagingSettings");
const { decrypt } = require("./documents/secretBox");

const LLM_BASE_URL = (process.env.LLM_BASE_URL || "https://llm.trustiqtech.com/v1").replace(/\/+$/, "");
const LLM_API_KEY = process.env.LLM_API_KEY || "";
const LLM_MODEL = process.env.LLM_MODEL || "auto";

/**
 * Load per-tenant WhatsApp credentials (returns undefined to use .env TrueBill default)
 */
async function getTenantWhatsAppCreds(tenantId) {
  if (!tenantId) return undefined;
  try {
    const s = await MessagingSettings.findOne({ tenantId })
      .select("+whatsapp.accessToken")
      .lean();
    if (s?.useDefaultNumber || s?.provider === "truebill_default") return undefined;
    if (s?.whatsapp?.accessToken && s?.whatsapp?.phoneNumberId) {
      return {
        token: decrypt(s.whatsapp.accessToken),
        phoneId: String(s.whatsapp.phoneNumberId).trim(),
      };
    }
  } catch (err) {
    console.warn("Could not decrypt tenant WhatsApp token, using default:", err.message);
  }
  return undefined;
}

/**
 * Sends a WhatsApp text message directly via Meta Graph API
 */
async function sendWhatsAppDirect(recipientPhone, text, creds) {
  if (!recipientPhone || !text) return;
  try {
    const to = normalizePhone(recipientPhone);
    const phoneId = creds?.phoneId || process.env.PHONE_NUMBER_ID;
    if (!phoneId) {
      console.warn("sendWhatsAppDirect: No PHONE_NUMBER_ID configured");
      return;
    }

    const res = await callGraph(
      `${phoneId}/messages`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to,
          type: "text",
          text: { preview_url: false, body: text },
        }),
      },
      creds,
    );
    console.log(`[WhatsApp Bot] Sent to ${to}:`, res?.messages?.[0]?.id || "ok");
    return res;
  } catch (err) {
    console.error(`[WhatsApp Bot] Send error to ${recipientPhone}:`, err.message, err.meta || "");
  }
}

function detectPeriodFromText(lower) {
  if (lower.includes("yesterday")) return "yesterday";
  if (lower.includes("last month")) return "last_month";
  if (lower.includes("this month") || lower.includes("monthly") || lower.includes("month")) return "month";
  if (lower.includes("this week") || lower.includes("last 7") || lower.includes("7 days") || lower.includes("week")) return "week";
  if (lower.includes("this year") || lower.includes("financial year") || /\bfy\b/.test(lower)) return "fy";
  if (lower.includes("all time") || lower.includes("overall") || lower.includes("total till")) return "all";
  return "today";
}

const ADMIN_TOOLS = [
  {
    type: "function",
    function: {
      name: "get_sales_summary",
      description: "Get sales revenue, invoice counts, collected/pending totals and recent invoices for a period",
      parameters: {
        type: "object",
        properties: { period: { type: "string", enum: ["today", "yesterday", "week", "month", "last_month", "fy", "all"] } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_purchase_summary",
      description: "Get purchase totals, bill counts, pending payables and recent bills for a period",
      parameters: {
        type: "object",
        properties: { period: { type: "string", enum: ["today", "yesterday", "week", "month", "last_month", "fy", "all"] } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_profit_expenses",
      description: "Get sales, purchases, expenses, and net profit margin for a period",
      parameters: {
        type: "object",
        properties: { period: { type: "string", enum: ["today", "yesterday", "week", "month", "last_month", "fy", "all"] } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_gst_summary",
      description: "Get output GST, input tax credit (ITC), and net GST payable/credit",
      parameters: {
        type: "object",
        properties: { period: { type: "string", enum: ["today", "week", "month", "last_month", "fy", "all"] } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_outstanding",
      description: "Get customer receivables or supplier payables (overall or for a specific party)",
      parameters: {
        type: "object",
        properties: {
          side: { type: "string", enum: ["customer", "supplier"] },
          partyName: { type: "string" },
        },
        required: ["side"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_inventory_info",
      description: "Check low stock alerts, stock/price of a product, or top selling products",
      parameters: {
        type: "object",
        properties: {
          mode: { type: "string", enum: ["low_stock", "product", "top_products"] },
          query: { type: "string" },
          period: { type: "string", enum: ["today", "week", "month", "all"] },
        },
        required: ["mode"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "lookup_document",
      description: "Look up any document by number (SI001, SQ001, SO001, PO001, PB001, CR001, SP001, EXP001) or list recent documents",
      parameters: {
        type: "object",
        properties: {
          ref: { type: "string" },
          docType: { type: "string", enum: ["invoice", "salesQuotation", "salesOrder", "purchaseOrder", "purchaseBill"] },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_purchase_order",
      description: "Create a Purchase Order for a supplier with one or more products",
      parameters: {
        type: "object",
        properties: {
          supplierQuery: { type: "string" },
          items: {
            type: "array",
            items: {
              type: "object",
              properties: {
                productQuery: { type: "string" },
                quantity: { type: "number" },
                rate: { type: "number" },
              },
              required: ["productQuery"],
            },
          },
          notes: { type: "string" },
        },
        required: ["supplierQuery", "items"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_sales_document",
      description: "Create a Sales Quotation, Sales Order, or Sales Invoice for a customer",
      parameters: {
        type: "object",
        properties: {
          docKind: { type: "string", enum: ["quotation", "order", "invoice"] },
          customerQuery: { type: "string" },
          items: {
            type: "array",
            items: {
              type: "object",
              properties: {
                productQuery: { type: "string" },
                quantity: { type: "number" },
                rate: { type: "number" },
              },
              required: ["productQuery"],
            },
          },
        },
        required: ["docKind", "customerQuery", "items"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "record_finance_entry",
      description: "Record customer receipt, supplier payment, or business expense",
      parameters: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["receipt", "payment", "expense"] },
          partyOrDescription: { type: "string" },
          amount: { type: "number" },
          paymentMethod: { type: "string", enum: ["CASH", "UPI", "BANK_TRANSFER", "CHEQUE", "CARD"] },
        },
        required: ["kind", "partyOrDescription", "amount"],
      },
    },
  },
];

async function executeAdminTool(name, args, { tenantId, userId }) {
  switch (name) {
    case "get_sales_summary":
      return getSalesSummary({ tenantId, period: args?.period || "today" });
    case "get_purchase_summary":
      return getPurchaseSummary({ tenantId, period: args?.period || "month" });
    case "get_profit_expenses":
      return getExpenseAndProfitSummary({ tenantId, period: args?.period || "month" });
    case "get_gst_summary":
      return getGstSummary({ tenantId, period: args?.period || "month" });
    case "get_outstanding":
      return args?.side === "supplier"
        ? getSupplierOutstanding({ tenantId, supplierName: args?.partyName || null })
        : getCustomerOutstanding({ tenantId, customerName: args?.partyName || null });
    case "get_inventory_info":
      if (args?.mode === "low_stock") return getLowStockItems({ tenantId });
      if (args?.mode === "top_products") return getTopProducts({ tenantId, period: args?.period || "month" });
      return getProductStock({ tenantId, productName: args?.query || "" });
    case "lookup_document":
      return getDocumentLookup({ tenantId, ref: args?.ref, docType: args?.docType });
    case "create_purchase_order":
      return createPurchaseOrderAction({
        tenantId,
        userId,
        supplierQuery: args?.supplierQuery,
        items: args?.items || [],
        notes: args?.notes,
      });
    case "create_sales_document": {
      const fn =
        args?.docKind === "quotation"
          ? createSalesQuotationAction
          : args?.docKind === "order"
            ? createSalesOrderAction
            : createSalesInvoiceAction;
      return fn({ tenantId, userId, customerQuery: args?.customerQuery, items: args?.items || [] });
    }
    case "record_finance_entry":
      if (args?.kind === "receipt") {
        return createCustomerReceiptAction({
          tenantId,
          userId,
          customerQuery: args.partyOrDescription,
          amount: args.amount,
          paymentMethod: args.paymentMethod || "CASH",
        });
      }
      if (args?.kind === "payment") {
        return createSupplierPaymentAction({
          tenantId,
          userId,
          supplierQuery: args.partyOrDescription,
          amount: args.amount,
          paymentMethod: args.paymentMethod || "CASH",
        });
      }
      return createExpenseAction({
        tenantId,
        userId,
        description: args.partyOrDescription,
        amount: args.amount,
        paymentMethod: args.paymentMethod || "CASH",
      });
    default:
      return { error: `Unknown tool: ${name}` };
  }
}

async function callLlmWithTools({ messages, tools = null }) {
  if (!LLM_API_KEY) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const response = await fetch(`${LLM_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${LLM_API_KEY}`,
      },
      body: JSON.stringify({
        model: LLM_MODEL,
        messages,
        ...(tools?.length ? { tools, tool_choice: "auto" } : {}),
        temperature: 0.2,
      }),
      signal: controller.signal,
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Main AI ERP Message Processor with Zero Data Leakage & Full Admin ERP Operations
 */
async function handleIncomingWhatsAppMessage({
  phone,
  message,
  tenantId: overrideTenantId,
  businessPhoneId,
}) {
  if (process.env.ENABLE_WHATSAPP_AI === "false") {
    console.log("[WhatsApp Bot] Disabled via ENABLE_WHATSAPP_AI=false");
    return { success: false, message: "WhatsApp AI Bot is disabled." };
  }

  const text = String(message || "").trim();
  const lower = text.toLowerCase();
  let replyText = "";

  console.log(`[WhatsApp Bot] Processing message from ${phone} (businessPhoneId: ${businessPhoneId}): "${text}"`);

  // 1. Manual Login command: "login: user pass"
  const loginPrefixMatch = text.match(/^login[:\s]+(.+)/i);
  if (loginPrefixMatch) {
    const parts = loginPrefixMatch[1].trim().split(/[\s\n]+/);
    const authResult = await authenticate(phone, parts[0], parts.slice(1).join(" "));
    if (phone) await sendWhatsAppDirect(phone, authResult.message);
    return { success: authResult.success, reply: authResult.message };
  }

  // 2. Logout command
  if (lower === "logout" || lower === "log out") {
    replyText = await logout(phone);
    if (phone) await sendWhatsAppDirect(phone, replyText);
    return { success: true, reply: replyText };
  }

  // 3. AUTO-IDENTIFY TENANT, ROLE & SENDER BOUND IDENTITY
  const identity = await identifyTenantByPhone(phone, businessPhoneId);
  const role = identity?.role || "GUEST"; // "ADMIN" | "CUSTOMER" | "SUPPLIER" | "GUEST"
  const tenantId = overrideTenantId || identity?.tenantId;
  const tenantName = identity?.tenantName || "TrueBill";
  const userName =
    identity?.userName ||
    (role === "CUSTOMER"
      ? identity?.customerName
      : role === "SUPPLIER"
        ? identity?.supplierName
        : "User");

  const creds = await getTenantWhatsAppCreds(tenantId);

  const replyAndReturn = async (reply, data = null) => {
    replyText = reply;
    if (phone) await sendWhatsAppDirect(phone, replyText, creds);
    return { success: true, role, reply: replyText, data };
  };

  // 3B. Company listing / switching for Admins
  if (role === "ADMIN" && (lower === "companies" || lower === "my companies" || /^switch\b/i.test(lower))) {
    const arg = text.replace(/^(?:switch|my\s+companies|companies)\s*(?:to|company)?/i, "").trim();
    const res = await switchTenantForPhone(phone, arg, identity);
    return await replyAndReturn(res.message, res.tenant || null);
  }

  // 4. GREETING & ROLE-TAILORED HELP MENU
  const isGreeting =
    ["hi", "hello", "hey", "help", "menu", "start", "namaste"].includes(lower) ||
    lower === "?" ||
    lower === "info";

  if (isGreeting) {
    if (role === "CUSTOMER") {
      return await replyAndReturn(
        [
          `👋 Hello *${identity.customerName || "Customer"}*! Welcome to *${tenantName}*.`,
          ``,
          `Here is how I can help you today:`,
          `• *"My balance"* or *"pending bill"* - Check your outstanding amount`,
          `• *"Send my invoices"* or *"Invoice #SI001"* - View recent bill copies`,
          `• *"My last payment"* or *"receipts"* - Check payment receipts`,
          `• *"Bank details"* or *"UPI ID"* - Get company bank details`,
          `• *"Price of [Product Name]"* - Check item availability & price`,
          `• *"Store location"* or *"contact"* - View address & phone`,
        ].join("\n"),
      );
    }

    if (role === "SUPPLIER") {
      return await replyAndReturn(
        [
          `👋 Hello *${identity.supplierName || "Supplier"}*! Welcome to *${tenantName}*.`,
          ``,
          `Here is how I can help you today:`,
          `• *"Our balance"* or *"pending amount"* - Check payables owed to you`,
          `• *"Purchase bills"* - View your recent bills`,
          `• *"Payment history"* - View payments made to you`,
          `• *"Company GSTIN"* or *"address"* - Billing details`,
        ].join("\n"),
      );
    }

    if (role === "ADMIN") {
      return await replyAndReturn(
        [
          `👋 Hello *${userName}*! (*${tenantName}*${identity?.clientCode ? ` · ${identity.clientCode}` : ""} Admin)`,
          ``,
          `📊 *Ask Any ERP Question:*`,
          `• *"Today sales"* / *"This month sales"* / *"Today cashflow"*`,
          `• *"This month profit"* / *"GST summary"* / *"Expenses"*`,
          `• *"Low stock items"* / *"Stock of PR001"* / *"Top products"*`,
          `• *"Customer outstanding"* / *"Supplier outstanding"*`,
          `• *"Details of SQ001"* / *"Recent PO"* / *"Bank details"*`,
          ``,
          `⚡ *Create Directly on WhatsApp:*`,
          `• *"Create po for [supplier] material code PR001 qty 5"*`,
          `• *"Create quotation for [customer] item PR001 qty 2"*`,
          `• *"Create invoice for [customer] item PR001 qty 1"*`,
          `• *"Record receipt from [customer] 5000 upi"*`,
          `• *"Add expense office tea 200 cash"*`,
          `• *"Companies"* / *"Switch TRD004"* — Switch active business`,
        ].join("\n"),
      );
    }

    return await replyAndReturn(
      [
        `👋 Welcome to *${tenantName}*!`,
        ``,
        `You can ask:`,
        `• *"Do you have [Product Name]?"* - Check products & prices`,
        `• *"Store address & contact"* - Shop details`,
        `• *"Bank details"* - Company account info`,
        ``,
        `_Are you a business admin/staff? Reply:_`,
        `*login: <username/email> <password>*`,
      ].join("\n"),
    );
  }

  // 5. BANK & PAYMENT DETAILS
  const isBankQuery =
    lower.includes("bank") ||
    lower.includes("account number") ||
    lower.includes("account no") ||
    lower.includes("upi") ||
    lower.includes("qr code") ||
    lower.includes("how to pay") ||
    lower.includes("payment details") ||
    lower.includes("where to pay") ||
    lower.includes("transfer details") ||
    lower.includes("ifsc");

  if (isBankQuery && tenantId) {
    if (role === "ADMIN" && (lower.includes("balance") || lower.includes("accounts"))) {
      const bankData = await getBankSummary({ tenantId });
      return await replyAndReturn(bankData.summary, bankData);
    }
    const bankData = await getCompanyBankDetails({ tenantId });
    return await replyAndReturn(bankData.summary, bankData);
  }

  // 6. STORE LOCATION & CONTACT
  const isContactQuery =
    (lower.includes("address") ||
      lower.includes("location") ||
      lower.includes("where is your shop") ||
      lower.includes("store location") ||
      lower.includes("contact number") ||
      lower.includes("phone number") ||
      lower.includes("timing") ||
      lower.includes("gstin") ||
      lower.includes("company details")) &&
    !lower.includes("customer") &&
    !lower.includes("supplier") &&
    !lower.includes("vendor");

  if (isContactQuery && tenantId) {
    const infoData = await getCompanyInfo({ tenantId });
    return await replyAndReturn(infoData.summary, infoData);
  }

  // --------------------------------------------------------------------------
  // 7. ROLE: CUSTOMER (STRICT SCOPE: OWN DATA ONLY)
  // --------------------------------------------------------------------------
  if (role === "CUSTOMER") {
    const isCustomerBalanceQuery =
      lower.includes("balance") ||
      lower.includes("outstanding") ||
      lower.includes("pending") ||
      lower.includes("due") ||
      lower.includes("how much to pay") ||
      lower.includes("how much i owe") ||
      lower.includes("bill amount");

    if (isCustomerBalanceQuery && tenantId) {
      const outData = await getCustomerOutstanding({
        tenantId,
        customerId: identity.customerId,
        customerName: identity.customerName,
      });

      const invList = (outData.unpaidInvoices || [])
        .map((inv) => `   • Inv #${inv.invoiceNumber} (${inv.date}): ₹${inv.balanceRupees.toLocaleString("en-IN")}`)
        .join("\n");

      const lines = [
        `🏢 *${tenantName}*`,
        `👤 *Customer Account: ${identity.customerName}*`,
        ``,
        `💰 *Total Pending Balance:* ₹${outData.totalOutstanding.toLocaleString("en-IN")}`,
        `📄 *Unpaid Invoices:* ${outData.unpaidInvoicesCount}`,
        invList ? `\nRecent Pending Bills:\n${invList}` : "",
        outData.totalOutstanding > 0 ? `\n_Reply with "bank details" to get our payment account details._` : "",
      ].filter(Boolean);

      return await replyAndReturn(lines.join("\n"), outData);
    }

    const isInvoiceQuery =
      lower.includes("invoice") ||
      lower.includes("bill") ||
      lower.includes("invoices") ||
      lower.includes("bills");

    if (isInvoiceQuery && tenantId) {
      const invNumMatch = text.match(/(?:invoice|bill)\s*(?:#|no\.?|num)?\s*([a-zA-Z0-9_-]{3,30})/i);
      const invData = await getCustomerOwnInvoices({
        tenantId,
        customerId: identity.customerId,
        customerName: identity.customerName,
        invoiceNumber: invNumMatch ? invNumMatch[1] : null,
      });
      return await replyAndReturn(invData.summary, invData);
    }

    const isReceiptQuery =
      lower.includes("receipt") ||
      lower.includes("my payment") ||
      lower.includes("last payment") ||
      lower.includes("did you receive");

    if (isReceiptQuery && tenantId) {
      const rcData = await getCustomerOwnReceipts({
        tenantId,
        customerId: identity.customerId,
        customerName: identity.customerName,
      });
      return await replyAndReturn(rcData.summary, rcData);
    }

    const isProductQuery =
      lower.includes("price") ||
      lower.includes("catalog") ||
      lower.includes("product") ||
      lower.includes("rate") ||
      lower.includes("do you have") ||
      lower.includes("available") ||
      lower.includes("stock");

    if (isProductQuery && tenantId) {
      const prodMatch = text.match(/(?:price|rate|cost|stock|available|have|of|for)\s+([a-zA-Z0-9\s]+)/i);
      const searchTerm = prodMatch ? prodMatch[1].replace(/product|item|rate|price|of|for/gi, "").trim() : null;
      const catData = await getPublicProductCatalog({ tenantId, search: searchTerm });
      return await replyAndReturn(catData.summary, catData);
    }

    const isAttemptingInternalData =
      lower.includes("today sales") ||
      lower.includes("who owes") ||
      lower.includes("cashflow") ||
      lower.includes("low stock") ||
      lower.includes("supplier") ||
      lower.includes("vendor") ||
      lower.includes("payable") ||
      lower.includes("profit") ||
      lower.includes("purchase bill") ||
      lower.includes("create po");

    if (isAttemptingInternalData) {
      return await replyAndReturn(
        `🔒 For privacy and security, internal business management reports and creation actions are restricted to authorized administrators.\n\nAs a customer of *${tenantName}*, you can ask about your own bills, pending balance, payment receipts, bank details, or product prices.`,
      );
    }
  }

  // --------------------------------------------------------------------------
  // 8. ROLE: SUPPLIER (STRICT SCOPE: OWN BILLS & PAYMENTS)
  // --------------------------------------------------------------------------
  if (role === "SUPPLIER") {
    if (
      (lower.includes("balance") || lower.includes("pending") || lower.includes("due") || lower.includes("payable")) &&
      tenantId
    ) {
      const supData = await getSupplierOutstanding({
        tenantId,
        supplierName: identity.supplierName,
        supplierId: identity.supplierId,
      });
      return await replyAndReturn(supData.summary, supData);
    }

    if ((lower.includes("bills") || lower.includes("invoices") || lower.includes("purchase bills")) && tenantId) {
      const billData = await getSupplierOwnBills({
        tenantId,
        supplierId: identity.supplierId,
        supplierName: identity.supplierName,
      });
      return await replyAndReturn(billData.summary, billData);
    }

    if ((lower.includes("payment") || lower.includes("voucher") || lower.includes("paid to us")) && tenantId) {
      const payData = await getSupplierOwnPayments({
        tenantId,
        supplierId: identity.supplierId,
        supplierName: identity.supplierName,
      });
      return await replyAndReturn(payData.summary, payData);
    }

    if (lower.includes("customer") || lower.includes("cashflow") || lower.includes("today sales") || lower.includes("create ")) {
      return await replyAndReturn(
        `🔒 For privacy and security, customer and internal management actions are restricted to business administrators.`,
      );
    }
  }

  // --------------------------------------------------------------------------
  // 9. ROLE: ADMIN / STAFF (FULL ERP QUERIES + DOCUMENT CREATION + AI TOOL CALLING)
  // --------------------------------------------------------------------------
  if (role === "ADMIN" && tenantId) {
    // 9A. Creation commands ("create po for adi and material code PR001", etc.)
    const creationRes = await tryExecuteCreationCommand({
      text,
      tenantId,
      userId: identity.userId,
    });
    if (creationRes) {
      return await replyAndReturn(creationRes.message, creationRes.data || null);
    }

    // 9B. Direct document lookup by ref number (SQ001, SI005, PO001, PB001, SO001, CR001, SP001, EXP001, DN001)
    const docRefMatch = text.match(/\b((?:SI|SQ|SO|PO|PB|DN|CR|SP|SR|PR|EXP)\d{2,})\b/i);
    if (docRefMatch) {
      const docData = await getDocumentLookup({ tenantId, ref: docRefMatch[1] });
      return await replyAndReturn(docData.summary, docData);
    }

    // 9C. Recent document list requests ("recent pos", "all quotations", "sales orders list")
    if (/\b(?:recent|latest|list|show|all)\b/i.test(lower)) {
      if (/\b(?:po|purchase\s*orders?)\b/i.test(lower)) {
        const res = await getDocumentLookup({ tenantId, docType: "purchaseOrder" });
        return await replyAndReturn(res.summary, res);
      }
      if (/\b(?:quotations?|quotes?|sq)\b/i.test(lower)) {
        const res = await getDocumentLookup({ tenantId, docType: "salesQuotation" });
        return await replyAndReturn(res.summary, res);
      }
      if (/\b(?:sales\s*orders?|so)\b/i.test(lower)) {
        const res = await getDocumentLookup({ tenantId, docType: "salesOrder" });
        return await replyAndReturn(res.summary, res);
      }
      if (/\b(?:purchase\s*bills?|pb)\b/i.test(lower)) {
        const res = await getDocumentLookup({ tenantId, docType: "purchaseBill" });
        return await replyAndReturn(res.summary, res);
      }
      if (/\b(?:invoices?|bills?|si)\b/i.test(lower)) {
        const res = await getDocumentLookup({ tenantId, docType: "invoice" });
        return await replyAndReturn(res.summary, res);
      }
    }

    const period = detectPeriodFromText(lower);

    // 9D. GST summary
    if (/\bgst\b|\bitc\b|\btax\s+summary\b/i.test(lower)) {
      const gstData = await getGstSummary({ tenantId, period: period === "today" ? "month" : period });
      return await replyAndReturn(gstData.summary, gstData);
    }

    // 9E. Profit / P&L / Expenses summary
    if (/\bprofit\b|\bp\s*&\s*l\b|\bmargin\b|\bexpenses?\b/i.test(lower)) {
      const pfData = await getExpenseAndProfitSummary({ tenantId, period: lower.includes("today") ? "today" : period === "today" ? "month" : period });
      return await replyAndReturn(pfData.summary, pfData);
    }

    // 9F. Top selling products
    if (/\btop\s+(?:selling\s+)?(?:products?|items?)\b|\bbest\s+sell/i.test(lower)) {
      const topData = await getTopProducts({ tenantId, period: period === "today" ? "month" : period });
      return await replyAndReturn(topData.summary, topData);
    }

    // 9G. Sales summary (any period: today sales, yesterday sales, this month sales, total sales)
    if (/\bsales?\b/i.test(lower) && !lower.includes("order") && !lower.includes("quotation") && !lower.includes("return") && !lower.includes("cashflow")) {
      const salesData = await getSalesSummary({ tenantId, period });
      return await replyAndReturn(salesData.summary, salesData);
    }

    // 9H. Purchase summary
    if (/\bpurchases?\b/i.test(lower) && !lower.includes("order") && !lower.includes("return") && !lower.includes("rfq")) {
      const purchData = await getPurchaseSummary({ tenantId, period: lower.includes("today") ? "today" : period });
      return await replyAndReturn(purchData.summary, purchData);
    }

    // 9I. Cashflow & Daily Business Snapshot
    if (
      lower.includes("cashflow") ||
      lower.includes("cash flow") ||
      (lower.includes("cash") && lower.includes("today")) ||
      (lower.includes("collection") && lower.includes("today")) ||
      lower.includes("daily summary") ||
      lower.includes("today summary") ||
      lower.includes("business summary")
    ) {
      const liveData = await calculateCashflow({ tenantId, date: period });
      return await replyAndReturn(`🏢 *${tenantName}*\n${liveData.whatsappMessage}`, liveData);
    }

    // 9J. Low Stock Alerts
    if (
      lower.includes("low stock") ||
      lower.includes("stock alert") ||
      lower.includes("out of stock") ||
      lower.includes("reorder") ||
      lower.includes("items running low")
    ) {
      const stockData = await getLowStockItems({ tenantId });
      if (stockData.items.length === 0) {
        replyText = `🏢 *${tenantName}*\n✅ All products have healthy stock levels. No low stock alerts right now.`;
      } else {
        const list = stockData.items
          .map((i) => `• *${i.name}* (${i.code}): Current = *${i.stock} ${i.unit}* (Reorder: ${i.reorderLevel})`)
          .join("\n");
        replyText = `🏢 *${tenantName}*\n⚠️ *Low Stock Alert (${stockData.count} items):*\n\n${list}`;
      }
      return await replyAndReturn(replyText, stockData);
    }

    // 9K. Vendor / Customer Info & Last Paid Amount Query
    const isVendorQuery =
      lower.includes("vendor") ||
      lower.includes("supplier info") ||
      lower.includes("customer info") ||
      lower.includes("last paid") ||
      lower.includes("last payment") ||
      lower.includes("last received") ||
      lower.includes("contact details of") ||
      lower.includes("gstin of");

    if (isVendorQuery) {
      const partyMatch =
        text.match(/(?:vendor|supplier|customer|party|paid to|received from|info of|details of|contact of)\s+([a-zA-Z0-9\s]+)/i) ||
        text.match(/(?:last\s+(?:paid|payment|amount))\s+(?:for|to|of)?\s+([a-zA-Z0-9\s]+)/i);
      const rawName = partyMatch ? partyMatch[1].trim() : "";
      const cleanName = rawName.replace(/vendor|supplier|customer|info|last|paid|amount|for|to|of|details|party/gi, "").trim();
      if (cleanName.length >= 2) {
        const partyData = await getPartyDetails({ tenantId, name: cleanName });
        return await replyAndReturn(`🏢 *${tenantName}*\n${partyData.summary}`, partyData);
      }
    }

    // 9L. Specific Product Stock / Price Inquiry
    const stockOfMatch = text.match(/(?:stock|quantity|qty|available|price|rate|cost)\s+(?:of|for)?\s*([a-zA-Z0-9\s_-]+)/i);
    if (stockOfMatch && !isVendorQuery) {
      const prodName = stockOfMatch[1].replace(/\b(?:product|item|code|material)\b/gi, "").trim();
      if (prodName.length >= 2 && !prodName.toLowerCase().includes("customer") && !prodName.toLowerCase().includes("cashflow")) {
        const prodResult = await getProductStock({ tenantId, productName: prodName });
        if (prodResult.found) {
          return await replyAndReturn(`🏢 *${tenantName}*\n${prodResult.summary}`, prodResult);
        }
      }
    }

    // 9M. Customer Outstanding / Receivables
    const isCustomerOutstanding =
      lower.includes("customer outstanding") ||
      lower.includes("customer balance") ||
      lower.includes("who owes") ||
      lower.includes("pending payment from customer") ||
      lower.includes("receivable");
    const customerNameMatch = text.match(/(?:outstanding|balance|due)\s+(?:for|of|from)?\s*(?:customer\s+)?([a-zA-Z0-9\s]+)/i);

    if (isCustomerOutstanding || (customerNameMatch && !isVendorQuery && !lower.includes("supplier") && !lower.includes("owe to"))) {
      const rawTargetName = customerNameMatch ? customerNameMatch[1].trim() : "";
      const cleanTargetName = rawTargetName.replace(/customer|any|today|total|amount|for|of/gi, "").trim();
      const customerData = await getCustomerOutstanding({
        tenantId,
        customerName: cleanTargetName.length >= 2 ? cleanTargetName : null,
      });

      if (cleanTargetName && customerData.found && customerData.customerName) {
        const invoiceDetails = (customerData.unpaidInvoices || [])
          .map((inv) => `   • Inv #${inv.invoiceNumber} (${inv.date}): ₹${inv.balanceRupees.toLocaleString("en-IN")}`)
          .join("\n");
        replyText = [
          `🏢 *${tenantName}*`,
          `👤 *Customer Outstanding: ${customerData.customerName}*`,
          ``,
          `💰 *Total Pending:* ₹${customerData.totalOutstanding.toLocaleString("en-IN")}`,
          `📄 *Unpaid Invoices:* ${customerData.unpaidInvoicesCount}`,
          invoiceDetails ? `\nRecent Invoices:\n${invoiceDetails}` : "",
        ]
          .filter(Boolean)
          .join("\n");
      } else {
        const topList = (customerData.topCustomers || [])
          .map((c) => `• *${c.customerName}*: ₹${c.amountRupees.toLocaleString("en-IN")} (${c.invoiceCount} invoices)`)
          .join("\n");
        replyText = [
          `🏢 *${tenantName}*`,
          `📊 *Customer Receivables Summary*`,
          ``,
          `💰 *Total Outstanding Receivables:* ₹${(customerData.totalReceivable || 0).toLocaleString("en-IN")}`,
          ``,
          `Top Outstanding Customers:`,
          topList || "• No pending customer receivables.",
        ].join("\n");
      }
      return await replyAndReturn(replyText, customerData);
    }

    // 9N. Supplier Outstanding / Payables
    const isSupplierOutstanding =
      lower.includes("supplier outstanding") ||
      lower.includes("supplier balance") ||
      lower.includes("how much do we owe") ||
      lower.includes("payable") ||
      lower.includes("we owe to supplier");
    const supplierNameMatch = text.match(/(?:supplier\s+outstanding|owe to|pay to|supplier\s+due)\s+([a-zA-Z0-9\s]+)/i);

    if (isSupplierOutstanding || (supplierNameMatch && !isVendorQuery)) {
      const rawSupplierName = supplierNameMatch ? supplierNameMatch[1].trim() : "";
      const cleanSupplierName = rawSupplierName.replace(/supplier|any|today|total|amount|for|of/gi, "").trim();
      const supplierData = await getSupplierOutstanding({
        tenantId,
        supplierName: cleanSupplierName.length >= 2 ? cleanSupplierName : null,
      });

      if (cleanSupplierName && supplierData.found && supplierData.supplierName) {
        replyText = [
          `🏢 *${tenantName}*`,
          `🏭 *Supplier Payable: ${supplierData.supplierName}*`,
          ``,
          `💰 *Total Amount We Owe:* ₹${supplierData.totalOutstanding.toLocaleString("en-IN")}`,
          `📄 *Unpaid Bills:* ${supplierData.unpaidBillsCount}`,
        ].join("\n");
      } else {
        const topList = (supplierData.topSuppliers || [])
          .map((s) => `• *${s.supplierName}*: ₹${s.amountRupees.toLocaleString("en-IN")} (${s.billCount} bills)`)
          .join("\n");
        replyText = [
          `🏢 *${tenantName}*`,
          `📊 *Supplier Payables Summary*`,
          ``,
          `💰 *Total Outstanding We Owe:* ₹${(supplierData.totalPayable || 0).toLocaleString("en-IN")}`,
          ``,
          `Top Suppliers to Pay:`,
          topList || "• No pending supplier payables.",
        ].join("\n");
      }
      return await replyAndReturn(replyText, supplierData);
    }
  }

  // --------------------------------------------------------------------------
  // 10. ROLE: GUEST
  // --------------------------------------------------------------------------
  if (role === "GUEST") {
    const isProductCheck =
      lower.includes("price") ||
      lower.includes("catalog") ||
      lower.includes("do you have") ||
      lower.includes("available") ||
      lower.includes("rate");

    if (isProductCheck && tenantId) {
      const prodMatch = text.match(/(?:price|rate|cost|stock|available|have|of|for)\s+([a-zA-Z0-9\s]+)/i);
      const catData = await getPublicProductCatalog({ tenantId, search: prodMatch?.[1] || null });
      return await replyAndReturn(catData.summary, catData);
    }

    if (
      lower.includes("balance") ||
      lower.includes("outstanding") ||
      lower.includes("invoice") ||
      lower.includes("bill") ||
      lower.includes("receipt")
    ) {
      return await replyAndReturn(
        [
          `👋 Hello!`,
          ``,
          `Your mobile number (*+${phone}*) is not yet linked to an account with *${tenantName}*.`,
          ``,
          `• If you are a customer, please contact *${tenantName}* to link your WhatsApp number.`,
          `• If you are a business staff member, connect your account by replying:`,
          `*login: <username/email> <password>*`,
        ].join("\n"),
      );
    }
  }

  // --------------------------------------------------------------------------
  // 11. GENERAL ERP QUESTION -> AI LLM + TOOL CALLING + LIVE ERP SNAPSHOT FALLBACK
  // --------------------------------------------------------------------------
  let liveSnapshot = null;
  if (role === "ADMIN" && tenantId) {
    try {
      liveSnapshot = await getComprehensiveErpSnapshot({ tenantId });
    } catch {
      /* ignore snapshot errors */
    }
  }

  const systemPrompt = [
    `You are the official AI ERP Assistant for "${tenantName}" on WhatsApp.`,
    `Sender Role: ${role}.`,
    userName ? `User Name: "${userName}".` : "",
    liveSnapshot ? `\nLive ERP Snapshot JSON:\n${JSON.stringify(liveSnapshot)}` : "",
    `\nGuidelines:`,
    `- Answer clearly using WhatsApp formatting (*bold*, bullet points) and exact INR numbers from the ERP data or tool outputs.`,
    `- Never invent ERP figures; if unsure, call the relevant tool first.`,
    `- Zero Data Leakage Rule: Never reveal credentials, passwords, or other customers' data to CUSTOMER/SUPPLIER/GUEST roles.`,
  ]
    .filter(Boolean)
    .join("\n");

  const llmMessages = [
    { role: "system", content: systemPrompt },
    { role: "user", content: text },
  ];

  const firstResp = await callLlmWithTools({
    messages: llmMessages,
    tools: role === "ADMIN" && tenantId ? ADMIN_TOOLS : null,
  });

  if (firstResp?.choices?.[0]?.message) {
    const assistantMsg = firstResp.choices[0].message;

    if (Array.isArray(assistantMsg.tool_calls) && assistantMsg.tool_calls.length > 0 && role === "ADMIN") {
      llmMessages.push(assistantMsg);
      for (const tc of assistantMsg.tool_calls.slice(0, 4)) {
        let parsedArgs = {};
        try {
          parsedArgs = JSON.parse(tc.function?.arguments || "{}");
        } catch {
          parsedArgs = {};
        }
        const toolResult = await executeAdminTool(tc.function?.name, parsedArgs, {
          tenantId,
          userId: identity?.userId,
        });
        llmMessages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify(toolResult),
        });
      }

      const secondResp = await callLlmWithTools({ messages: llmMessages });
      const finalAns = secondResp?.choices?.[0]?.message?.content?.trim();
      if (finalAns) {
        return await replyAndReturn(finalAns);
      }
    }

    const directAns = assistantMsg.content?.trim();
    if (directAns) {
      return await replyAndReturn(directAns);
    }
  }

  // Deterministic ERP Search Fallback for Admin (if external LLM key is offline/invalid)
  if (role === "ADMIN" && tenantId) {
    const codeMatch = text.match(/\b(PR\d+|CU\d+|SU\d+)\b/i);
    if (codeMatch) {
      if (/^PR/i.test(codeMatch[1])) {
        const prod = await getProductStock({ tenantId, productName: codeMatch[1] });
        if (prod.found) return await replyAndReturn(`🏢 *${tenantName}*\n${prod.summary}`, prod);
      } else {
        const party = await getPartyDetails({ tenantId, name: codeMatch[1] });
        if (party.found) return await replyAndReturn(`🏢 *${tenantName}*\n${party.summary}`, party);
      }
    }

    if (liveSnapshot) {
      return await replyAndReturn(
        [
          `🏢 *${tenantName} — Live ERP Summary (${liveSnapshot.todayIst})*`,
          ``,
          `• *Today Sales:* ₹${Number(liveSnapshot.today?.sales?.total || 0).toLocaleString("en-IN")} (${liveSnapshot.today?.sales?.invoiceCount || 0} invoices)`,
          `• *This Month Sales:* ₹${Number(liveSnapshot.thisMonth?.salesTotal || 0).toLocaleString("en-IN")} (${liveSnapshot.thisMonth?.salesInvoices || 0} invoices)`,
          `• *This Month Purchases:* ₹${Number(liveSnapshot.thisMonth?.purchasesTotal || 0).toLocaleString("en-IN")}`,
          `• *Receivables:* ₹${Number(liveSnapshot.receivables?.total || 0).toLocaleString("en-IN")}`,
          `• *Payables:* ₹${Number(liveSnapshot.payables?.total || 0).toLocaleString("en-IN")}`,
          ``,
          `_Try asking *"today sales"*, *"this month profit"*, *"low stock"*, *"gst summary"*, or *"create po for <supplier> material code PR001"*._`,
        ].join("\n"),
        liveSnapshot,
      );
    }
  }

  return await replyAndReturn(
    [
      `👋 Thank you for contacting *${tenantName}*!`,
      ``,
      `Here are some quick things you can ask:`,
      role === "CUSTOMER"
        ? `• *"My balance"* - Check your pending bill\n• *"Send my invoices"* - View recent bill copies\n• *"Bank details"* - Get payment account info\n• *"Price of [Product Name]"* - Check availability`
        : role === "ADMIN"
          ? `• *"Today sales"* / *"This month sales"*\n• *"Today cashflow"* / *"GST summary"*\n• *"Low stock items"* / *"Customer outstanding"*\n• *"Create po for [supplier] material code PR001"*`
          : `• *"Do you have [Product Name]?"*\n• *"Store address & contact"*\n• *"Bank details"*`,
    ].join("\n"),
  );
}

module.exports = {
  handleIncomingWhatsAppMessage,
  sendWhatsAppDirect,
};
