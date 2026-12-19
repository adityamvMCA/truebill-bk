"use strict";

const crypto = require("crypto");

const sha256Hex = (bufOrStr) =>
  crypto.createHash("sha256").update(bufOrStr || "").digest("hex");

const sha1Hex = (bufOrStr) =>
  crypto.createHash("sha1").update(bufOrStr || "").digest("hex");

const hmac = (key, data) =>
  crypto.createHmac("sha256", key).update(data).digest();

const encodeRfc3986 = (str) =>
  encodeURIComponent(str).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

const cleanCred = (val) =>
  String(val || "")
    .trim()
    .replace(/^["']|["']$/g, "");

const buildCanonicalQuery = (params = {}) =>
  Object.keys(params)
    .filter((k) => params[k] !== undefined && params[k] !== null && params[k] !== "")
    .sort()
    .map((k) => `${encodeRfc3986(k)}=${encodeRfc3986(String(params[k]))}`)
    .join("&");

const normalizeEndpoint = (endpoint) => {
  const raw = String(endpoint || "https://s3.us-east-005.backblazeb2.com").trim();
  const withProto = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  return withProto.replace(/\/+$/, "");
};

const extractXmlTag = (xml, tag) => {
  const match = String(xml || "").match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "i"));
  return match ? match[1].trim() : "";
};

const decodeXmlEntities = (str) =>
  String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");

const validateCreds = ({ accessKeyId, secretAccessKey, bucketName }) => {
  const cleanAccessKeyId = cleanCred(accessKeyId);
  const cleanSecretKey = cleanCred(secretAccessKey);
  const cleanBucket = String(bucketName || "").trim();

  if (!cleanAccessKeyId || !cleanSecretKey) {
    const err = new Error("Backblaze B2 Key ID and Application Key are required.");
    err.statusCode = 400;
    throw err;
  }
  if (cleanAccessKeyId.startsWith("K00")) {
    const err = new Error(
      "You entered the secret Application Key (starts with K00...) into the keyID field. Enter your keyID in keyID and the secret in Application Key.",
    );
    err.statusCode = 400;
    throw err;
  }
  if (!/^[a-zA-Z0-9]+$/.test(cleanAccessKeyId)) {
    const err = new Error(
      "Backblaze keyID format is invalid (extra spaces or symbols found). Copy the exact keyID from Backblaze → Application Keys.",
    );
    err.statusCode = 400;
    throw err;
  }
  if (!cleanBucket) {
    const err = new Error("Backblaze B2 Bucket Name is required.");
    err.statusCode = 400;
    throw err;
  }

  return { cleanAccessKeyId, cleanSecretKey, cleanBucket };
};

/* ============================================================================
   BACKBLAZE B2 NATIVE API (supports Master Keys, 12-char Account IDs, & App Keys)
============================================================================ */

const shouldPreferB2Native = ({ endpoint, accessKeyId, secretAccessKey }) => {
  const isB2 = !endpoint || /backblazeb2\.com/i.test(endpoint);
  if (!isB2) return false;
  // Account IDs (12 chars) or Master App Keys (42-char 005...) only work on B2 Native API
  return accessKeyId.length === 12 || !secretAccessKey.startsWith("K");
};

const b2Authorize = async ({ accessKeyId, secretAccessKey, bucketName }) => {
  const basic = Buffer.from(`${accessKeyId}:${secretAccessKey}`, "utf8").toString("base64");
  const resp = await fetch("https://api.backblazeb2.com/b2api/v2/b2_authorize_account", {
    method: "GET",
    headers: { Authorization: `Basic ${basic}` },
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const err = new Error(
      `Backblaze B2 auth error (${resp.status}): ${data?.message || data?.code || "Unauthorized"}`,
    );
    err.statusCode = 400;
    throw err;
  }

  let bucketId = data?.allowed?.bucketId || "";
  if (!bucketId) {
    const listResp = await fetch(`${data.apiUrl}/b2api/v2/b2_list_buckets`, {
      method: "POST",
      headers: {
        Authorization: data.authorizationToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        accountId: data.accountId,
        bucketName,
      }),
    });
    const listData = await listResp.json().catch(() => ({}));
    if (!listResp.ok) {
      const err = new Error(
        `Backblaze B2 bucket lookup failed (${listResp.status}): ${listData?.message || listData?.code}`,
      );
      err.statusCode = 400;
      throw err;
    }
    const found = (listData.buckets || []).find((b) => b.bucketName === bucketName);
    if (!found) {
      const err = new Error(`Backblaze B2 bucket "${bucketName}" was not found on this account.`);
      err.statusCode = 404;
      throw err;
    }
    bucketId = found.bucketId;
  }

  return {
    apiUrl: data.apiUrl,
    downloadUrl: data.downloadUrl,
    authorizationToken: data.authorizationToken,
    accountId: data.accountId,
    bucketId,
  };
};

const b2NativeListObjects = async ({
  accessKeyId,
  secretAccessKey,
  bucketName,
  prefix = "",
  maxKeys = 200,
}) => {
  const auth = await b2Authorize({ accessKeyId, secretAccessKey, bucketName });
  const resp = await fetch(`${auth.apiUrl}/b2api/v2/b2_list_file_names`, {
    method: "POST",
    headers: {
      Authorization: auth.authorizationToken,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      bucketId: auth.bucketId,
      prefix: String(prefix || ""),
      maxFileCount: Math.min(1000, Math.max(1, Number(maxKeys) || 200)),
    }),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const err = new Error(
      `Backblaze B2 list error (${resp.status}): ${data?.message || data?.code}`,
    );
    err.statusCode = 400;
    throw err;
  }

  const items = (data.files || []).map((f) => ({
    key: f.fileName,
    fileName: String(f.fileName || "").split("/").pop(),
    lastModified: f.uploadTimestamp ? new Date(f.uploadTimestamp).toISOString() : "",
    sizeBytes: Number(f.contentLength) || 0,
    fileId: f.fileId,
    etag: f.contentSha1 || "",
  }));

  items.sort((a, b) => new Date(b.lastModified || 0) - new Date(a.lastModified || 0));
  return items;
};

const b2NativePutObject = async ({
  accessKeyId,
  secretAccessKey,
  bucketName,
  key,
  buffer,
  contentType = "application/gzip",
}) => {
  const auth = await b2Authorize({ accessKeyId, secretAccessKey, bucketName });
  const urlResp = await fetch(`${auth.apiUrl}/b2api/v2/b2_get_upload_url`, {
    method: "POST",
    headers: {
      Authorization: auth.authorizationToken,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ bucketId: auth.bucketId }),
  });
  const urlData = await urlResp.json().catch(() => ({}));
  if (!urlResp.ok || !urlData.uploadUrl) {
    const err = new Error(
      `Backblaze B2 get_upload_url failed (${urlResp.status}): ${urlData?.message || urlData?.code}`,
    );
    err.statusCode = 400;
    throw err;
  }

  const payload = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || "");
  const cleanKey = String(key || "")
    .replace(/^\/+/, "")
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");

  const upResp = await fetch(urlData.uploadUrl, {
    method: "POST",
    headers: {
      Authorization: urlData.authorizationToken,
      "X-Bz-File-Name": cleanKey,
      "Content-Type": contentType || "b2/x-auto",
      "X-Bz-Content-Sha1": sha1Hex(payload),
    },
    body: payload,
  });
  const upData = await upResp.json().catch(() => ({}));
  if (!upResp.ok) {
    const err = new Error(
      `Backblaze B2 upload error (${upResp.status}): ${upData?.message || upData?.code}`,
    );
    err.statusCode = upResp.status >= 500 ? 502 : 400;
    throw err;
  }

  return { status: upResp.status, data: upData };
};

const b2NativeGetObject = async ({
  accessKeyId,
  secretAccessKey,
  bucketName,
  key,
}) => {
  const auth = await b2Authorize({ accessKeyId, secretAccessKey, bucketName });
  const encodedPath = String(key || "")
    .replace(/^\/+/, "")
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  const url = `${auth.downloadUrl}/file/${encodeURIComponent(bucketName)}/${encodedPath}`;
  const resp = await fetch(url, {
    method: "GET",
    headers: { Authorization: auth.authorizationToken },
  });
  const buf = Buffer.from(await resp.arrayBuffer());
  if (!resp.ok) {
    const err = new Error(`Backblaze B2 download failed (${resp.status})`);
    err.statusCode = resp.status >= 500 ? 502 : 400;
    throw err;
  }
  return buf;
};

const b2NativeDeleteObject = async ({
  accessKeyId,
  secretAccessKey,
  bucketName,
  key,
}) => {
  const auth = await b2Authorize({ accessKeyId, secretAccessKey, bucketName });
  const cleanKey = String(key || "").replace(/^\/+/, "");
  const listResp = await fetch(`${auth.apiUrl}/b2api/v2/b2_list_file_versions`, {
    method: "POST",
    headers: {
      Authorization: auth.authorizationToken,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      bucketId: auth.bucketId,
      startFileName: cleanKey,
      prefix: cleanKey,
      maxFileCount: 20,
    }),
  });
  const listData = await listResp.json().catch(() => ({}));
  const versions = (listData.files || []).filter((f) => f.fileName === cleanKey);
  for (const v of versions) {
    await fetch(`${auth.apiUrl}/b2api/v2/b2_delete_file_version`, {
      method: "POST",
      headers: {
        Authorization: auth.authorizationToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ fileName: v.fileName, fileId: v.fileId }),
    });
  }
  return { deleted: versions.length > 0 };
};

/* ============================================================================
   S3 SIGNATURE V4 CLIENT
============================================================================ */

const signAndRequestS3 = async ({
  method = "GET",
  endpoint,
  region = "us-east-005",
  accessKeyId,
  secretAccessKey,
  bucketName,
  key = "",
  query = {},
  body = null,
  contentType = "",
}) => {
  const { cleanAccessKeyId, cleanSecretKey, cleanBucket } = validateCreds({
    accessKeyId,
    secretAccessKey,
    bucketName,
  });

  const base = normalizeEndpoint(endpoint);
  const urlObj = new URL(base);
  const host = urlObj.host;

  const cleanKey = String(key || "").replace(/^\/+/, "");
  const pathSegments = [encodeRfc3986(cleanBucket)];
  if (cleanKey) {
    for (const seg of cleanKey.split("/")) {
      pathSegments.push(encodeRfc3986(seg));
    }
  }
  const canonicalUri = `/${pathSegments.join("/")}`;
  const canonicalQuery = buildCanonicalQuery(query);

  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);

  const payloadBuf =
    body === null || body === undefined
      ? Buffer.alloc(0)
      : Buffer.isBuffer(body)
        ? body
        : Buffer.from(String(body), "utf8");
  const payloadHash = sha256Hex(payloadBuf);

  const headersMap = {
    host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };
  if (contentType && payloadBuf.length > 0) {
    headersMap["content-type"] = contentType;
  }

  const signedHeaderKeys = Object.keys(headersMap).sort();
  const canonicalHeaders = signedHeaderKeys
    .map((k) => `${k}:${String(headersMap[k]).trim()}\n`)
    .join("");
  const signedHeaders = signedHeaderKeys.join(";");

  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmac(`AWS4${cleanSecretKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  const signature = crypto
    .createHmac("sha256", kSigning)
    .update(stringToSign)
    .digest("hex");

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${cleanAccessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const fullUrl = `${base}${canonicalUri}${canonicalQuery ? `?${canonicalQuery}` : ""}`;
  const resp = await fetch(fullUrl, {
    method: method.toUpperCase(),
    headers: {
      ...headersMap,
      Authorization: authorization,
    },
    body: ["GET", "HEAD", "DELETE"].includes(method.toUpperCase()) ? undefined : payloadBuf,
  });

  const arrayBuf = await resp.arrayBuffer();
  const respBuffer = Buffer.from(arrayBuf);

  if (!resp.ok) {
    const errText = respBuffer.toString("utf8");
    const s3Msg = extractXmlTag(errText, "Message") || extractXmlTag(errText, "Code");
    const hint = /Malformed Access Key Id/i.test(s3Msg)
      ? " — verify you entered the 25-char Application keyID (starts with 005...), NOT Bucket ID or Key Name."
      : /Signature/i.test(s3Msg)
        ? " — verify that the keyID and Application Key belong to the same Backblaze key, and Region matches your Endpoint (e.g. us-east-005)."
        : "";
    const err = new Error(
      s3Msg
        ? `Backblaze B2 error (${resp.status}): ${s3Msg}${hint}`
        : `Backblaze B2 request failed with HTTP ${resp.status}`,
    );
    err.statusCode = resp.status >= 500 ? 502 : 400;
    err.s3Message = s3Msg;
    throw err;
  }

  return {
    status: resp.status,
    headers: resp.headers,
    buffer: respBuffer,
  };
};

/* ============================================================================
   UNIFIED OPERATIONS (S3 + automatic Backblaze B2 Native API support)
============================================================================ */

const listObjects = async (opts) => {
  const { cleanAccessKeyId, cleanSecretKey, cleanBucket } = validateCreds(opts);
  const args = { ...opts, accessKeyId: cleanAccessKeyId, secretAccessKey: cleanSecretKey, bucketName: cleanBucket };

  if (shouldPreferB2Native(args)) {
    return b2NativeListObjects(args);
  }

  try {
    const { buffer } = await signAndRequestS3({
      ...args,
      method: "GET",
      query: {
        "list-type": "2",
        prefix: opts.prefix || "",
        "max-keys": String(opts.maxKeys || 200),
      },
    });

    const xml = buffer.toString("utf8");
    const items = [];
    const matches = xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/gi);
    for (const m of matches) {
      const block = m[1];
      const key = decodeXmlEntities(extractXmlTag(block, "Key"));
      const lastModified = extractXmlTag(block, "LastModified");
      const size = Number(extractXmlTag(block, "Size")) || 0;
      const etag = decodeXmlEntities(extractXmlTag(block, "ETag")).replace(/"/g, "");
      if (key) {
        items.push({
          key,
          fileName: key.split("/").pop(),
          lastModified,
          sizeBytes: size,
          etag,
        });
      }
    }

    items.sort((a, b) => new Date(b.lastModified || 0) - new Date(a.lastModified || 0));
    return items;
  } catch (err) {
    if (/not enabled for S3 API access/i.test(err?.s3Message || err?.message || "")) {
      return b2NativeListObjects(args);
    }
    throw err;
  }
};

const putObject = async (opts) => {
  const { cleanAccessKeyId, cleanSecretKey, cleanBucket } = validateCreds(opts);
  const args = { ...opts, accessKeyId: cleanAccessKeyId, secretAccessKey: cleanSecretKey, bucketName: cleanBucket };

  if (shouldPreferB2Native(args)) {
    return b2NativePutObject(args);
  }

  try {
    return await signAndRequestS3({
      ...args,
      method: "PUT",
      body: opts.buffer,
      contentType: opts.contentType || "application/gzip",
    });
  } catch (err) {
    if (/not enabled for S3 API access/i.test(err?.s3Message || err?.message || "")) {
      return b2NativePutObject(args);
    }
    throw err;
  }
};

const getObject = async (opts) => {
  const { cleanAccessKeyId, cleanSecretKey, cleanBucket } = validateCreds(opts);
  const args = { ...opts, accessKeyId: cleanAccessKeyId, secretAccessKey: cleanSecretKey, bucketName: cleanBucket };

  if (shouldPreferB2Native(args)) {
    return b2NativeGetObject(args);
  }

  try {
    const res = await signAndRequestS3({
      ...args,
      method: "GET",
    });
    return res.buffer;
  } catch (err) {
    if (/not enabled for S3 API access/i.test(err?.s3Message || err?.message || "")) {
      return b2NativeGetObject(args);
    }
    throw err;
  }
};

const deleteObject = async (opts) => {
  const { cleanAccessKeyId, cleanSecretKey, cleanBucket } = validateCreds(opts);
  const args = { ...opts, accessKeyId: cleanAccessKeyId, secretAccessKey: cleanSecretKey, bucketName: cleanBucket };

  if (shouldPreferB2Native(args)) {
    return b2NativeDeleteObject(args);
  }

  try {
    return await signAndRequestS3({
      ...args,
      method: "DELETE",
    });
  } catch (err) {
    if (/not enabled for S3 API access/i.test(err?.s3Message || err?.message || "")) {
      return b2NativeDeleteObject(args);
    }
    throw err;
  }
};

module.exports = {
  normalizeEndpoint,
  listObjects,
  putObject,
  getObject,
  deleteObject,
};
