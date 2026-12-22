const fs = require("fs");
const path = require("path");

const {
  cert,
  getApps,
  initializeApp,
} = require("firebase-admin/app");

const resolveServiceAccount = () => {
  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    return JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
  }
  if (process.env.FIREBASE_SERVICE_ACCOUNT_BASE64) {
    const raw = Buffer.from(
      process.env.FIREBASE_SERVICE_ACCOUNT_BASE64,
      "base64",
    ).toString("utf8");
    return JSON.parse(raw);
  }

  const candidates = [
    process.env.FIREBASE_SERVICE_ACCOUNT_PATH,
    "/app/downloads/firebase-service-account.json",
    path.resolve(process.cwd(), "firebase-service-account.json"),
  ].filter(Boolean);

  const existingPath = candidates.find((p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });

  if (!existingPath) {
    const error = new Error(
      process.env.FIREBASE_SERVICE_ACCOUNT_PATH
        ? `Firebase service-account file not found: ${process.env.FIREBASE_SERVICE_ACCOUNT_PATH}`
        : "FIREBASE_SERVICE_ACCOUNT_PATH is not configured",
    );
    error.isFirebaseConfigError = true;
    throw error;
  }

  try {
    return JSON.parse(fs.readFileSync(existingPath, "utf8"));
  } catch (error) {
    const configError = new Error(
      `Unable to read Firebase service-account file: ${error.message}`,
    );
    configError.isFirebaseConfigError = true;
    throw configError;
  }
};

const initializeFirebaseAdmin = () => {
  if (getApps().length > 0) {
    return getApps()[0];
  }

  const serviceAccount = resolveServiceAccount();

  if (
    serviceAccount.type !== "service_account" ||
    !serviceAccount.project_id ||
    !serviceAccount.client_email ||
    !serviceAccount.private_key
  ) {
    const error = new Error(
      "Invalid Firebase service-account configuration",
    );

    error.isFirebaseConfigError = true;

    throw error;
  }

  const firebaseApp = initializeApp({
    credential: cert(serviceAccount),
  });

  console.log(
    `Firebase Admin initialized: ${serviceAccount.project_id}`,
  );

  return firebaseApp;
};

const initializeFirebaseAdminSafe = () => {
  try {
    return initializeFirebaseAdmin();
  } catch (error) {
    if (error.isFirebaseConfigError) {
      console.warn(
        `Firebase Admin skipped: ${error.message}`,
      );

      return null;
    }

    throw error;
  }
};

module.exports = {
  initializeFirebaseAdmin,
  initializeFirebaseAdminSafe,
};