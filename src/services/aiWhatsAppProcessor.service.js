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
} = require("./aiErpTools.service");
const { identifyTenantByPhone, authenticate, logout } = require("./whatsappAuth.service");
const { callGraph, normalizePhone } = require("./whatsapp.service");
const MessagingSettings = require("../models/MessagingSettings");
const { decrypt } = require("./documents/secretBox");

// LLM settings from environment or fallback
const LLM_BASE_URL = process.env.LLM_BASE_URL || "https://llm.trustiqtech.com/v1";
const LLM_API_KEY = process.env.LLM_API_KEY || "";
const LLM_MODEL = process.env.LLM_MODEL || "auto";

/**
 * Load per-tenant WhatsApp credentials (if saved in MessagingSettings)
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
      creds
    );
    console.log(`[WhatsApp Bot] Sent to ${to}:`, res?.messages?.[0]?.id || "ok");
    return res;
  } catch (err) {
    console.error(`[WhatsApp Bot] Send error to ${recipientPhone}:`, err.message, err.meta || "");
  }
}

/**
 * Main AI ERP Message Processor with Zero Data Leakage & Strict Role Security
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
    const credsPart = loginPrefixMatch[1].trim();
    const parts = credsPart.split(/[\s\n]+/);
    const identifier = parts[0];
    const password = parts.slice(1).join(" ");

    const authResult = await authenticate(phone, identifier, password);
    replyText = authResult.message;
    if (phone) await sendWhatsAppDirect(phone, replyText);
    return { success: authResult.success, reply: replyText };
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

  // Helper dispatcher
  const replyAndReturn = async (reply, data = null) => {
    replyText = reply;
    if (phone) await sendWhatsAppDirect(phone, replyText, creds);
    return { success: true, role, reply: replyText, data };
  };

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
          `• *"Bank details"* or *"UPI ID"* - Get company bank details for payment`,
          `• *"Price of [Product Name]"* - Check item availability & price`,
          `• *"Store location"* or *"contact"* - View address & phone`,
        ].join("\n")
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
        ].join("\n")
      );
    }

    if (role === "ADMIN") {
      return await replyAndReturn(
        [
          `👋 Hello *${userName}*! (*${tenantName}* Admin Portal)`,
          ``,
          `Here is what you can ask:`,
          `• *"Today sales"* or *"Today cashflow"* - Live daily snapshot`,
          `• *"Low stock items"* - Inventory alert`,
          `• *"Customer outstanding"* (or *"balance of [Name]"*) - Receivables`,
          `• *"Supplier outstanding"* (or *"payable to [Name]"*) - Payables`,
          `• *"Stock of [Product Name]"* - Quantity & rates`,
          `• *"Vendor details of [Name]"* - Contact & last payment`,
          `• *"Bank details"* - View company accounts`,
        ].join("\n")
      );
    }

    // GUEST / UNREGISTERED
    return await replyAndReturn(
      [
        `👋 Welcome to *${tenantName}*!`,
        ``,
        `You can ask:`,
        `• *"Do you have [Product Name]?"* - Check products & prices`,
        `• *"Store address & contact"* - Shop details`,
        `• *"Bank details"* - Company account info for payment`,
        ``,
        `_Are you a business staff member? Reply:_`,
        `*login: <username/email> <password>*`,
      ].join("\n")
    );
  }

  // 5. OFFICIAL COMPANY BANK & PAYMENT DETAILS (Available to all verified roles & guests)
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
    const bankData = await getCompanyBankDetails({ tenantId });
    return await replyAndReturn(bankData.summary, bankData);
  }

  // 6. STORE LOCATION, CONTACT & ADDRESS (Available to all)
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
  // 7. ROLE: CUSTOMER INQUIRIES (STRICT SCOPE: ONLY THEIR OWN DATA)
  // --------------------------------------------------------------------------
  if (role === "CUSTOMER") {
    // (A) Customer Balance / Outstanding Inquiry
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

    // (B) Customer Invoice / Bill Inquiry
    const isInvoiceQuery =
      lower.includes("invoice") ||
      lower.includes("bill") ||
      lower.includes("invoices") ||
      lower.includes("bill copy") ||
      lower.includes("bills") ||
      lower.includes("bill details");

    if (isInvoiceQuery && tenantId) {
      const invNumMatch = text.match(/(?:invoice|bill)\s*(?:#|no\.?|num)?\s*([a-zA-Z0-9_-]{3,30})/i);
      const invoiceNumber = invNumMatch ? invNumMatch[1] : null;

      const invData = await getCustomerOwnInvoices({
        tenantId,
        customerId: identity.customerId,
        customerName: identity.customerName,
        invoiceNumber,
      });

      return await replyAndReturn(invData.summary, invData);
    }

    // (C) Customer Payment Receipts
    const isReceiptQuery =
      lower.includes("receipt") ||
      lower.includes("receipts") ||
      lower.includes("my payment") ||
      lower.includes("payment receipt") ||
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

    // (D) Product Availability & Public Price Check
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

    // (E) SECURITY DEFENSE: Prevent Customer from accessing internal reports
    const isAttemptingInternalData =
      lower.includes("today sales") ||
      lower.includes("who owes") ||
      lower.includes("cashflow") ||
      lower.includes("low stock") ||
      lower.includes("supplier") ||
      lower.includes("vendor") ||
      lower.includes("payable") ||
      lower.includes("profit") ||
      lower.includes("purchase bill");

    if (isAttemptingInternalData) {
      return await replyAndReturn(
        `🔒 For privacy and security, internal business management reports are restricted to authorized administrators.\n\nAs a customer of *${tenantName}*, you can ask about your own bills, pending balance, payment receipts, bank details, or product prices.`
      );
    }
  }

  // --------------------------------------------------------------------------
  // 8. ROLE: SUPPLIER INQUIRIES (STRICT SCOPE: ONLY THEIR OWN BILLS & PAYMENTS)
  // --------------------------------------------------------------------------
  if (role === "SUPPLIER") {
    // (A) Supplier Balance / Payables to them
    const isSupplierBalanceQuery =
      lower.includes("balance") ||
      lower.includes("pending") ||
      lower.includes("due") ||
      lower.includes("how much will you pay") ||
      lower.includes("our bills") ||
      lower.includes("payable");

    if (isSupplierBalanceQuery && tenantId) {
      const supData = await getSupplierOutstanding({
        tenantId,
        supplierName: identity.supplierName,
        supplierId: identity.supplierId,
      });
      return await replyAndReturn(supData.summary, supData);
    }

    // (B) Supplier Bills
    const isBillsQuery = lower.includes("bills") || lower.includes("invoices") || lower.includes("purchase bills");
    if (isBillsQuery && tenantId) {
      const billData = await getSupplierOwnBills({
        tenantId,
        supplierId: identity.supplierId,
        supplierName: identity.supplierName,
      });
      return await replyAndReturn(billData.summary, billData);
    }

    // (C) Payments Made to Supplier
    const isPaymentQuery =
      lower.includes("payment") || lower.includes("voucher") || lower.includes("transferred") || lower.includes("paid to us");
    if (isPaymentQuery && tenantId) {
      const payData = await getSupplierOwnPayments({
        tenantId,
        supplierId: identity.supplierId,
        supplierName: identity.supplierName,
      });
      return await replyAndReturn(payData.summary, payData);
    }

    // (D) Security defense against customer/internal data
    if (lower.includes("customer") || lower.includes("cashflow") || lower.includes("today sales")) {
      return await replyAndReturn(
        `🔒 For privacy and security, customer and internal management reports are restricted to business administrators.`
      );
    }
  }

  // --------------------------------------------------------------------------
  // 9. ROLE: ADMIN / STAFF INQUIRIES (FULL ERP REPORTING)
  // --------------------------------------------------------------------------
  if (role === "ADMIN" && tenantId) {
    // (A) Vendor / Customer Info & Last Paid Amount Query
    const isVendorQuery =
      lower.includes("vendor") ||
      lower.includes("supplier info") ||
      lower.includes("customer info") ||
      lower.includes("vendor info") ||
      lower.includes("last paid") ||
      lower.includes("last payment") ||
      lower.includes("last received") ||
      lower.includes("contact details of") ||
      lower.includes("gstin of");

    const partyMatch =
      text.match(/(?:vendor|supplier|customer|party|paid to|received from|info of|details of|contact of)\s+([a-zA-Z0-9\s]+)/i) ||
      text.match(/(?:last\s+(?:paid|payment|amount))\s+(?:for|to|of)?\s+([a-zA-Z0-9\s]+)/i);

    if (isVendorQuery) {
      const rawName = partyMatch ? partyMatch[1].trim() : "";
      const cleanName = rawName.replace(/vendor|supplier|customer|info|last|paid|amount|for|to|of|details|party/gi, "").trim();

      if (cleanName.length >= 2) {
        const partyData = await getPartyDetails({ tenantId, name: cleanName });
        return await replyAndReturn(`🏢 *${tenantName}*\n${partyData.summary}`, partyData);
      }
    }

    // (B) Low Stock Inventory Alerts
    const isLowStock =
      lower.includes("low stock") ||
      lower.includes("stock alert") ||
      lower.includes("out of stock") ||
      lower.includes("reorder") ||
      lower.includes("items running low");

    if (isLowStock) {
      const stockData = await getLowStockItems({ tenantId });
      if (stockData.items.length === 0) {
        replyText = `🏢 *${tenantName}*\n✅ All products have healthy stock levels. No low stock alerts right now.`;
      } else {
        const list = stockData.items
          .map((i) => `• *${i.name}*: Current = *${i.stock} ${i.unit}* (Reorder Level: ${i.reorderLevel})`)
          .join("\n");
        replyText = `🏢 *${tenantName}*\n⚠️ *Low Stock Alert (${stockData.count} items):*\n\n${list}`;
      }
      return await replyAndReturn(replyText, stockData);
    }

    // (C) Specific Product Stock Inquiry
    const stockOfMatch = text.match(/(?:stock|quantity|qty|available)\s+(?:of|for)?\s+([a-zA-Z0-9\s]+)/i);
    if (stockOfMatch && !isLowStock && !isVendorQuery) {
      const prodName = stockOfMatch[1].trim();
      if (prodName.length >= 3 && !prodName.toLowerCase().includes("customer") && !prodName.toLowerCase().includes("cashflow")) {
        const prodResult = await getProductStock({ tenantId, productName: prodName });
        if (prodResult.found) {
          return await replyAndReturn(`🏢 *${tenantName}*\n${prodResult.summary}`, prodResult);
        }
      }
    }

    // (D) Customer Outstanding / Receivables Inquiry
    const isCustomerOutstanding =
      lower.includes("customer outstanding") ||
      lower.includes("customer balance") ||
      lower.includes("who owes") ||
      lower.includes("pending payment from customer") ||
      lower.includes("receivable") ||
      lower.includes("outstanding amount for customer");

    const customerNameMatch = text.match(/(?:outstanding|balance|due)\s+(?:for|of|from)?\s+(?:customer\s+)?([a-zA-Z0-9\s]+)/i);

    if (isCustomerOutstanding || (customerNameMatch && !isVendorQuery)) {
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
        ].filter(Boolean).join("\n");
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

    // (E) Supplier Outstanding / Payables Inquiry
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

    // (F) Cashflow & Sales Summary
    const isCashflowQuery =
      lower.includes("cashflow") ||
      lower.includes("cash flow") ||
      (lower.includes("cash") && lower.includes("today")) ||
      (lower.includes("collection") && lower.includes("today")) ||
      lower.includes("sales today") ||
      lower.includes("today sales") ||
      lower.includes("daily summary") ||
      lower.includes("today summary");

    if (isCashflowQuery) {
      const liveData = await calculateCashflow({ tenantId });
      replyText = `🏢 *${tenantName}*\n` + liveData.whatsappMessage;
      return await replyAndReturn(replyText, liveData);
    }
  }

  // --------------------------------------------------------------------------
  // 10. ROLE: GUEST INQUIRIES (PUBLIC CATALOG & PRICING)
  // --------------------------------------------------------------------------
  if (role === "GUEST") {
    // Product availability inquiry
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

    // Attempting to ask for personal financial balance without account link
    const isAskingFinancialData =
      lower.includes("balance") ||
      lower.includes("outstanding") ||
      lower.includes("invoice") ||
      lower.includes("bill") ||
      lower.includes("receipt");

    if (isAskingFinancialData) {
      return await replyAndReturn(
        [
          `👋 Hello!`,
          ``,
          `Your mobile number (*+${phone}*) is not yet linked to an account with *${tenantName}*.`,
          ``,
          `• If you are a customer, please contact *${tenantName}* to link your WhatsApp number.`,
          `• If you are a business staff member, please connect your account by replying:`,
          `*login: <username/email> <password>*`,
        ].join("\n")
      );
    }
  }

  // --------------------------------------------------------------------------
  // 11. GENERAL CONVERSATIONAL QUERY -> AI LLM FALLBACK (STRICT DATA LEAK GUARDS)
  // --------------------------------------------------------------------------
  let businessSnapshot = "";
  // ONLY provide business snapshot to ADMIN role! Never to CUSTOMER or GUEST!
  if (role === "ADMIN" && tenantId) {
    try {
      const snap = await calculateCashflow({ tenantId });
      businessSnapshot = `Live Admin Context for "${tenantName}":
- Inflow today: Rs. ${snap.inflow.total}
- Outflow today: Rs. ${snap.outflow.total}
- Net Cashflow: Rs. ${snap.netCashflow}
- Sales today: Rs. ${snap.sales.total} (${snap.sales.invoiceCount} invoices)`;
    } catch (e) {}
  }

  const systemPrompt = [
    `You are the official AI assistant for "${tenantName}" on WhatsApp.`,
    `Sender Role: ${role}.`,
    userName ? `User Name: "${userName}".` : "",
    businessSnapshot ? `\n${businessSnapshot}` : "",
    `\nSecurity and Privacy Guidelines:`,
    `- Answer the user's inquiry clearly, helpfully, and concisely using WhatsApp formatting (*bold*, bullet points).`,
    `- Zero Data Leakage Rule: NEVER reveal internal credentials, database structure, passwords, or data of any other customer or party.`,
    `- If the user is a CUSTOMER or GUEST, do NOT discuss other customers' balances, supplier purchase rates, internal profits, or admin reports.`,
    `- If asked about unauthorized accounting information, politely explain that such data requires an administrator login.`,
  ].filter(Boolean).join("\n");

  try {
    const response = await fetch(`${LLM_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${LLM_API_KEY}`,
      },
      body: JSON.stringify({
        model: LLM_MODEL,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: text },
        ],
        temperature: 0.3,
      }),
    });

    if (response.ok) {
      const data = await response.json();
      const answer = data.choices?.[0]?.message?.content?.trim();
      if (answer) {
        return await replyAndReturn(answer);
      }
    }
  } catch (err) {
    console.warn("[WhatsApp Bot] LLM fallback unavailable:", err.message);
  }

  // Final deterministic fallback if LLM is offline or unconfigured
  return await replyAndReturn(
    [
      `👋 Thank you for contacting *${tenantName}*!`,
      ``,
      `I couldn't quite understand your request. Here are some quick things you can ask:`,
      role === "CUSTOMER"
        ? `• *"My balance"* - Check your pending bill\n• *"Send my invoices"* - View recent bill copies\n• *"Bank details"* - Get payment account info\n• *"Price of [Product Name]"* - Check availability`
        : role === "ADMIN"
        ? `• *"Today sales"* / *"Today cashflow"*\n• *"Low stock items"*\n• *"Customer outstanding"*\n• *"Supplier outstanding"*`
        : `• *"Do you have [Product Name]?"*\n• *"Store address & contact"*\n• *"Bank details"*`,
    ].join("\n")
  );
}

module.exports = {
  handleIncomingWhatsAppMessage,
  sendWhatsAppDirect,
};
