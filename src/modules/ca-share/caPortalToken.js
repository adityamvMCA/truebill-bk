"use strict";

const crypto = require("crypto");

const getSigningSecret = () =>
  String(
    process.env.DOC_LINK_SECRET ||
      process.env.JWT_SECRET ||
      "truebill-ca-portal-fallback-secret",
  );

const signBody = (body) =>
  crypto.createHmac("sha256", getSigningSecret()).update(body).digest("base64url");

const createCaPortalToken = ({ tenantId, shareId, expiresAt }) => {
  const expMs =
    expiresAt instanceof Date
      ? expiresAt.getTime()
      : new Date(expiresAt).getTime();

  const body = Buffer.from(
    JSON.stringify({
      t: String(tenantId),
      s: String(shareId),
      e: expMs,
      k: "ca",
    }),
  ).toString("base64url");

  return `${body}.${signBody(body)}`;
};

const verifyCaPortalToken = (token) => {
  const clean = String(token || "").trim();
  const parts = clean.split(".");
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  if (!body || !sig) return null;

  const expected = signBody(body);
  if (
    sig.length !== expected.length ||
    !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))
  ) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (parsed.k !== "ca" || !parsed.t || !parsed.s) return null;
    if (!parsed.e || Number(parsed.e) < Date.now()) return null;
    return {
      tenantId: String(parsed.t),
      shareId: String(parsed.s),
      expiresAt: new Date(Number(parsed.e)),
    };
  } catch {
    return null;
  }
};

const hashPin = (pin) => {
  const clean = String(pin || "").trim();
  if (!clean) return "";
  const salt = crypto.randomBytes(8).toString("hex");
  const digest = crypto
    .createHmac("sha256", getSigningSecret())
    .update(`${salt}:${clean}`)
    .digest("hex");
  return `${salt}:${digest}`;
};

const verifyPin = (pin, storedHash) => {
  const clean = String(pin || "").trim();
  const [salt, expected] = String(storedHash || "").split(":");
  if (!clean || !salt || !expected) return false;
  const actual = crypto
    .createHmac("sha256", getSigningSecret())
    .update(`${salt}:${clean}`)
    .digest("hex");
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
};

const createUnlockProof = ({ shareId, pinHash }) => {
  const exp = Date.now() + 6 * 60 * 60 * 1000; // 6 hours browser session
  const body = Buffer.from(
    JSON.stringify({ s: String(shareId), e: exp }),
  ).toString("base64url");
  const sig = crypto
    .createHmac("sha256", `${getSigningSecret()}:${pinHash}`)
    .update(body)
    .digest("base64url");
  return `${body}.${sig}`;
};

const verifyUnlockProof = ({ token, shareId, pinHash }) => {
  const parts = String(token || "").split(".");
  if (parts.length !== 2) return false;
  const [body, sig] = parts;
  const expected = crypto
    .createHmac("sha256", `${getSigningSecret()}:${pinHash}`)
    .update(body)
    .digest("base64url");
  if (
    !sig ||
    sig.length !== expected.length ||
    !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))
  ) {
    return false;
  }
  try {
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    return String(parsed.s) === String(shareId) && Number(parsed.e) >= Date.now();
  } catch {
    return false;
  }
};

module.exports = {
  createCaPortalToken,
  verifyCaPortalToken,
  hashPin,
  verifyPin,
  createUnlockProof,
  verifyUnlockProof,
};
