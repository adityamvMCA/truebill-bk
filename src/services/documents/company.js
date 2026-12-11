/* Maps the Tenant model record (and optional TaxConfiguration) to the
   cleaned `company` prop expected by print templates and PDF renderers.
   Omits empty values so client defaults aren't overwritten by "". */
const clean = (obj = {}) =>
  Object.fromEntries(
    Object.entries(obj).filter(
      ([, v]) => v !== undefined && v !== null && v !== "",
    ),
  );

const companyFrom = (tenant = {}, taxConfig = null) => {
  const t = tenant || {};
  const b = t.bank || t.bankDetails || {};

  const fullAddress =
    typeof t.address === "string" && (t.city || t.state || t.pincode)
      ? [t.address, t.city, t.state, t.pincode].filter(Boolean).join(", ")
      : t.address;

  const bank = clean({
    name: b.name || b.bankName,
    accountNo: b.accountNo || b.accountNumber,
    ifsc: b.ifsc || b.ifscCode,
    branch: b.branch,
  });

  return {
    ...clean({
      name: t.businessName || t.companyName || t.name,
      logo: t.logo || t.logoUrl,
      tagline: t.tagline,
      address: fullAddress,
      phone: t.phone || t.mobile || t.businessPhone,
      email: t.email,
      gstin: t.gstNo || t.gstin || t.gstNumber || taxConfig?.gstin,
      pan: t.panNo || t.pan,
      state: t.state,
      upi: t.upi || t.upiId || b.upi,
      terms: t.termsAndConditions || t.invoiceTerms,
    }),
    ...(Object.keys(bank).length ? { bank } : {}),
  };
};

module.exports = { companyFrom };
