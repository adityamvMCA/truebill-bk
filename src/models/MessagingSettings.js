const mongoose = require("mongoose");

const rate = {
  invoice: { type: Number, default: 0 },
  reminder: { type: Number, default: 0 },
  message: { type: Number, default: 0 },
};

const moduleRuleSchema = new mongoose.Schema(
  {
    enabled: { type: Boolean, default: true },
    autoSend: { type: Boolean, default: false },
    templateName: { type: String, trim: true, default: "sales_invoice_bill_truebill" },
    headerType: { type: String, enum: ["image", "document", "none"], default: "image" },
    language: { type: String, trim: true, default: "en" },
  },
  { _id: false },
);

module.exports = mongoose.model(
  "MessagingSettings",
  new mongoose.Schema(
    {
      tenantId: { type: mongoose.Schema.Types.ObjectId, required: true, unique: true },
      mode: { type: String, enum: ["manual", "business"], default: "manual" },
      provider: { type: String, default: "meta" },
      businessNumber: String,
      whatsappEnabled: { type: Boolean, default: true },
      useDefaultNumber: { type: Boolean, default: false },
      whatsapp: {
        phoneNumberId: { type: String, trim: true, default: "" },
        accessToken: { type: String, select: false, default: "" },
      },
      rates: {
        whatsapp: {
          ...rate,
          invoice: { type: Number, default: 0.12 },
          reminder: { type: Number, default: 0.12 },
        },
        email: rate,
      },
      /* Per-module WhatsApp template & enable/disable rules */
      moduleRules: { type: Map, of: moduleRuleSchema, default: {} },
      /* Template the user picked per document kind: { invoice: "inv08", ... } */
      printTemplates: { type: Map, of: String, default: {} },
    },
    { timestamps: true },
  ),
);
