const Tenant = require("../../models/Tenant"); // adjust path
const MessagingSettings = require("../../models/MessagingSettings");
const { verifyDocToken } = require("./documentToken");
const { getDocumentType } = require("./registry");
const { companyFrom } = require("./company");
const { getTenantAccountingModels } = require("../../tenancy/tenantAccountingModels");
const { getReadyTenantConnection, ensureTenantConnection } = require("../../tenancy/tenantConnectionManager");

exports.data = async (req, res) => {
  const cleanToken = String(req.params.token || "")
    .replace(/^(?:\{\{\d+\}\}|%7B%7B\d+%7D%7D)+/i, "")
    .trim();
  const parsed = verifyDocToken(cleanToken);
  if (!parsed) return res.sendStatus(410);

  try {
    const def = getDocumentType(parsed.docType);

    const tenant = await Tenant.findById(parsed.tenantId);
    if (!tenant) return res.sendStatus(404);

    await ensureTenantConnection(tenant);
    const models = getTenantAccountingModels(getReadyTenantConnection(tenant));

    const [document, settings, taxConfig] = await Promise.all([
      def.load({ models, tenantId: tenant._id, ref: parsed.ref }),
      MessagingSettings.findOne({ tenantId: tenant._id }).lean(),
      models.TaxConfiguration
        ? models.TaxConfiguration.findOne({ tenantId: tenant._id }).lean()
        : Promise.resolve(null),
    ]);

    const printTemplates = settings?.printTemplates;
    const templateId =
      printTemplates instanceof Map
        ? printTemplates.get(def.printKind)
        : printTemplates?.[def.printKind];

    res.set("Cache-Control", "no-store");
    res.set("X-Robots-Tag", "noindex");
    res.json({
      printKind: def.printKind,
      document,
      templateId: templateId || undefined,
      company: companyFrom(tenant, taxConfig),
    });
  } catch (error) {
    res.sendStatus(error.statusCode === 404 ? 404 : 500);
  }
};