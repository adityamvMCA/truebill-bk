const crypto = require("crypto");
const secretBox = require("../services/documents/secretBox");

const VALID_MONGO_PROTOCOLS = ["mongodb://", "mongodb+srv://"];

const fallbackKey = () =>
  crypto
    .createHash("sha256")
    .update(String(process.env.JWT_SECRET || "truebill-backup-fallback-key"))
    .digest();

const encryptTenantSecret = (plain) => {
  const value = String(plain || "").trim();
  if (!value) return "";
  if (process.env.SETTINGS_ENCRYPTION_KEY?.length === 64) {
    return secretBox.encrypt(value);
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", fallbackKey(), iv);
  const enc = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), enc]
    .map((buf) => buf.toString("base64"))
    .join(".");
};

const decryptTenantSecret = (payload) => {
  if (!payload) return "";
  const raw = String(payload).trim();
  if (!raw) return "";

  try {
    if (process.env.SETTINGS_ENCRYPTION_KEY?.length === 64) {
      return secretBox.decrypt(raw);
    }
  } catch {
    // Fall back if secret was encrypted when SETTINGS_ENCRYPTION_KEY was unset
  }

  const [iv, tag, enc] = raw
    .split(".")
    .map((part) => Buffer.from(part, "base64"));
  const decipher = crypto.createDecipheriv("aes-256-gcm", fallbackKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
};

/**
 * Validates that a string is a properly formatted MongoDB / MongoDB Atlas URI.
 */
const validateMongoConnectionUri = (rawUri) => {
  const uri = String(rawUri || "").trim();
  if (!uri) {
    throw new Error("MongoDB connection URI is required for external Atlas clusters");
  }

  const lower = uri.toLowerCase();
  if (!VALID_MONGO_PROTOCOLS.some((prefix) => lower.startsWith(prefix))) {
    throw new Error("MongoDB URI must start with mongodb+srv:// or mongodb://");
  }

  const withoutScheme = uri.replace(/^mongodb(?:\+srv)?:\/\//i, "");
  const authorityPart = withoutScheme.split(/[/?#]/)[0] || "";
  const hostSection = authorityPart.includes("@")
    ? authorityPart.split("@").slice(-1)[0]
    : authorityPart;

  if (!hostSection || !hostSection.trim()) {
    throw new Error("MongoDB URI must include a valid cluster host");
  }

  if (/\s/.test(uri)) {
    throw new Error("MongoDB URI cannot contain whitespace");
  }

  return uri;
};

/**
 * Extracts only the redacted host list (no credentials, query params, or paths).
 */
const redactMongoHost = (rawUri) => {
  try {
    const uri = String(rawUri || "").trim();
    if (!uri) return "";
    const withoutScheme = uri.replace(/^mongodb(?:\+srv)?:\/\//i, "");
    const authority = withoutScheme.split(/[/?#]/)[0] || "";
    const hostPart = authority.includes("@")
      ? authority.split("@").slice(-1)[0]
      : authority;
    return hostPart.trim();
  } catch {
    return "";
  }
};

/**
 * Sanitizes a Tenant document/object so encrypted URIs are never sent to clients.
 */
const sanitizeTenant = (tenantDoc) => {
  if (!tenantDoc) return tenantDoc;
  const plain =
    typeof tenantDoc.toObject === "function" ? tenantDoc.toObject() : { ...tenantDoc };
  delete plain.externalMongoUriEncrypted;
  return plain;
};

module.exports = {
  encryptTenantSecret,
  decryptTenantSecret,
  validateMongoConnectionUri,
  redactMongoHost,
  sanitizeTenant,
};
