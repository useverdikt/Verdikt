"use strict";

const path = require("path");
const fs = require("fs");
const crypto = require("crypto");

function loadDotEnv() {
  const envPath = path.join(__dirname, "..", "..", ".env");
  if (!fs.existsSync(envPath)) return;
  const raw = fs.readFileSync(envPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf("=");
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    let value = trimmed.slice(idx + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}

loadDotEnv();

const NODE_ENV = process.env.NODE_ENV || "development";
const IS_PROD_LIKE = NODE_ENV === "production" || process.env.REQUIRE_SECURE_CONFIG === "1";

const PORT = process.env.PORT || 8787;
const DEFAULT_JWT_SECRET = "dev-insecure-change-with-env-JWT_SECRET";
const JWT_SECRET = process.env.JWT_SECRET || DEFAULT_JWT_SECRET;
/** Local dev default; must match `openssl ... -hmac "${WEBHOOK_SECRET:-dev-webhook-secret}"` in scripts/test-e2e.sh */
const DEFAULT_DEV_WEBHOOK_SECRET = "dev-webhook-secret";
/** Local dev fallback when a workspace has no per-workspace inbound secret yet (dev/test only). */
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || (IS_PROD_LIKE ? "" : DEFAULT_DEV_WEBHOOK_SECRET);
/** Optional GitHub webhook secret for POST /api/hooks/github (PR label trigger). */
const GITHUB_WEBHOOK_SECRET = (process.env.GITHUB_WEBHOOK_SECRET || "").trim();
/** GitHub App config for install/connect flow. */
const GITHUB_APP_ID = (process.env.GITHUB_APP_ID || "").trim();
const GITHUB_APP_SLUG = (process.env.GITHUB_APP_SLUG || "").trim();
const GITHUB_APP_PRIVATE_KEY = (process.env.GITHUB_APP_PRIVATE_KEY || "").trim();
const GITHUB_APP_INSTALL_URL = (process.env.GITHUB_APP_INSTALL_URL || "").trim();
const PUBLIC_APP_URL = (process.env.PUBLIC_APP_URL || process.env.FRONTEND_URL || "").trim();
const ENCRYPTION_MASTER_KEY_RAW = (process.env.ENCRYPTION_MASTER_KEY || "").trim();
const DEFAULT_DEV_CERT_SIGNING_KEY = "dev-insecure-change-with-env-CERT_SIGNING_KEY";
const CERT_SIGNING_KEY =
  (process.env.CERT_SIGNING_KEY || (IS_PROD_LIKE ? "" : DEFAULT_DEV_CERT_SIGNING_KEY)).trim();

/** Minimum lengths when NODE_ENV=production or REQUIRE_SECURE_CONFIG=1 */
const MIN_JWT_SECRET_LEN = 32;
const MIN_WEBHOOK_SECRET_LEN = 24;
const BCRYPT_ROUNDS = 10;
const LOGIN_RATE_LIMIT_PER_MINUTE = Math.max(1, Number(process.env.LOGIN_RATE_LIMIT_PER_MINUTE || 12));
const ENABLE_THRESHOLD_SUGGESTIONS = process.env.ENABLE_THRESHOLD_SUGGESTIONS !== "0";
const ENABLE_THRESHOLD_SUGGESTIONS_LLM = process.env.ENABLE_THRESHOLD_SUGGESTIONS_LLM === "1";
const ENABLE_ASSISTIVE_LLM = process.env.ENABLE_ASSISTIVE_LLM === "1";
const AI_CALL_TIMEOUT_MS = Number(process.env.AI_CALL_TIMEOUT_MS || 3500);
const AI_CALL_RETRIES = Math.max(0, Number(process.env.AI_CALL_RETRIES || 1));
const AI_PROVIDER = String(process.env.AI_PROVIDER || "gemini").toLowerCase();
const AI_MODEL =
  process.env.AI_MODEL ||
  (AI_PROVIDER === "gemini" ? "gemini-2.0-flash" : "claude-3-5-haiku-latest");
const AI_PROVIDER_API_KEY =
  AI_PROVIDER === "gemini" ? process.env.GEMINI_API_KEY || "" : process.env.ANTHROPIC_API_KEY || "";
const sharedPkg = require("../lib/sharedPkg");
const DEFAULT_COLLECTION_WINDOW_MINUTES = sharedPkg.defaultCollectionWindowMinutes;
const WEBHOOK_RATE_LIMIT_PER_MINUTE = Number(process.env.WEBHOOK_RATE_LIMIT_PER_MINUTE || 120);
const ALLOWED_RELEASE_TYPES = sharedPkg.getAllowedReleaseTypesSet();
const AI_SIGNAL_IDS = sharedPkg.aiSignalIds;
const AI_SIGNAL_DEFINITIONS = sharedPkg.aiSignalDefinitions;
const SECURITY_SIGNAL_IDS = sharedPkg.securitySignalIds || [];
const SECURITY_SIGNAL_DEFINITIONS = sharedPkg.securitySignalDefinitions || {};
const SIGNAL_ALIAS_MAP = sharedPkg.signalAliasMap;

/** HttpOnly session cookie name (JWT). CSRF uses a separate readable cookie + X-CSRF-Token header. */
const AUTH_COOKIE_NAME = (process.env.AUTH_COOKIE_NAME || "vdk_auth").trim() || "vdk_auth";
const CSRF_COOKIE_NAME = (process.env.CSRF_COOKIE_NAME || "vdk_csrf").trim() || "vdk_csrf";
const COOKIE_MAX_AGE_MS = Math.max(60_000, Number(process.env.AUTH_COOKIE_MAX_AGE_MS || 7 * 24 * 60 * 60 * 1000));
/** Optional `redis://` URL for distributed rate limits (multi-instance). When unset, in-memory maps are used. */
const REDIS_URL = (process.env.REDIS_URL || "").trim();
const API_REPLICA_COUNT_RAW = Number(process.env.API_REPLICA_COUNT || 1);
const API_REPLICA_COUNT = Number.isFinite(API_REPLICA_COUNT_RAW)
  ? Math.max(1, Math.floor(API_REPLICA_COUNT_RAW))
  : 1;
const REQUIRE_DISTRIBUTED_RATE_LIMITS =
  process.env.REQUIRE_DISTRIBUTED_RATE_LIMITS === "1" || API_REPLICA_COUNT > 1;
const OUTBOX_MODE = String(process.env.OUTBOX_MODE || "shadow").trim().toLowerCase();
/** Optional HTTPS witness endpoint for signed audit-chain tips. One POST, no retry. */
const AUDIT_ANCHOR_URL = (process.env.AUDIT_ANCHOR_URL || "").trim();
/** Optional PKCS8 PEM. When unset, new certs stay HMAC-SHA256. */
const CERT_ED25519_PRIVATE_KEY = (process.env.CERT_ED25519_PRIVATE_KEY || "").trim();
let CERT_ED25519_PUBLIC_KEY_PEM = "";
if (CERT_ED25519_PRIVATE_KEY) {
  try {
    const privateKey = crypto.createPrivateKey(CERT_ED25519_PRIVATE_KEY);
    CERT_ED25519_PUBLIC_KEY_PEM = crypto
      .createPublicKey(privateKey)
      .export({ type: "spki", format: "pem" })
      .toString();
  } catch {
    throw new Error("Refusing to start: CERT_ED25519_PRIVATE_KEY is not a valid PKCS8 PEM.");
  }
}
const INTERNAL_WORKSPACE_VIEWER_EMAILS = String(process.env.INTERNAL_WORKSPACE_VIEWER_EMAILS || "")
  .split(",")
  .map((entry) => entry.trim().toLowerCase())
  .filter(Boolean);

/** Supabase Dashboard → Settings → API → JWT Secret (session exchange + optional future use). */
const SUPABASE_JWT_SECRET = (process.env.SUPABASE_JWT_SECRET || "").trim();

function isInternalWorkspaceViewerEmail(email) {
  const normalized = String(email || "").trim().toLowerCase();
  if (!normalized) return false;
  return INTERNAL_WORKSPACE_VIEWER_EMAILS.some((entry) =>
    entry.startsWith("@") ? normalized.endsWith(entry) : normalized === entry
  );
}

/** When false, POST /api/auth/register returns 403 (design-partner / invite-only phase). */
const ALLOW_PUBLIC_REGISTRATION = (() => {
  const raw = process.env.ALLOW_PUBLIC_REGISTRATION;
  if (raw === "1" || String(raw).toLowerCase() === "true") return true;
  if (raw === "0" || String(raw).toLowerCase() === "false") return false;
  return !IS_PROD_LIKE;
})();

if (IS_PROD_LIKE && JWT_SECRET === DEFAULT_JWT_SECRET) {
  throw new Error("Refusing to start with default JWT_SECRET in production-like mode.");
}
if (IS_PROD_LIKE && (!WEBHOOK_SECRET || !String(WEBHOOK_SECRET).trim())) {
  throw new Error("Refusing to start without WEBHOOK_SECRET in production-like mode.");
}
if (IS_PROD_LIKE && JWT_SECRET.length < MIN_JWT_SECRET_LEN) {
  throw new Error(
    `Refusing to start: JWT_SECRET must be at least ${MIN_JWT_SECRET_LEN} characters in production-like mode (use openssl rand -hex 32 or similar).`
  );
}
if (IS_PROD_LIKE && WEBHOOK_SECRET.length < MIN_WEBHOOK_SECRET_LEN) {
  throw new Error(
    `Refusing to start: WEBHOOK_SECRET must be at least ${MIN_WEBHOOK_SECRET_LEN} characters in production-like mode.`
  );
}
if (IS_PROD_LIKE && CERT_SIGNING_KEY.length < MIN_JWT_SECRET_LEN) {
  throw new Error(
    `Refusing to start: CERT_SIGNING_KEY must be at least ${MIN_JWT_SECRET_LEN} characters in production-like mode.`
  );
}
if (IS_PROD_LIKE && CERT_SIGNING_KEY === JWT_SECRET) {
  throw new Error("Refusing to start: CERT_SIGNING_KEY must be independent from JWT_SECRET.");
}
if (IS_PROD_LIKE && INTERNAL_WORKSPACE_VIEWER_EMAILS.length > 0) {
  throw new Error(
    "Refusing to start: INTERNAL_WORKSPACE_VIEWER_EMAILS must be empty in production-like mode; use audited workspace membership instead."
  );
}
if (IS_PROD_LIKE && REQUIRE_DISTRIBUTED_RATE_LIMITS && !REDIS_URL) {
  throw new Error(
    "Refusing to start without REDIS_URL when API_REPLICA_COUNT > 1 or REQUIRE_DISTRIBUTED_RATE_LIMITS=1."
  );
}
if (IS_PROD_LIKE && process.env.DATABASE_SSL_REJECT_UNAUTHORIZED === "0") {
  throw new Error(
    "Refusing to start: DATABASE_SSL_REJECT_UNAUTHORIZED=0 is not allowed in production-like mode."
  );
}
if (IS_PROD_LIKE && AUDIT_ANCHOR_URL && !AUDIT_ANCHOR_URL.startsWith("https://")) {
  throw new Error("Refusing to start: AUDIT_ANCHOR_URL must be https in production-like mode.");
}
if (!["off", "shadow", "primary"].includes(OUTBOX_MODE)) {
  throw new Error("Refusing to start: OUTBOX_MODE must be off, shadow, or primary.");
}
if (IS_PROD_LIKE) {
  const hex = ENCRYPTION_MASTER_KEY_RAW.startsWith("0x")
    ? ENCRYPTION_MASTER_KEY_RAW.slice(2)
    : ENCRYPTION_MASTER_KEY_RAW;
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error(
      "ENCRYPTION_MASTER_KEY is required in production-like mode: 64 hex characters (32 bytes) for AES-256-GCM at-rest encryption."
    );
  }
}
if (!IS_PROD_LIKE && JWT_SECRET === DEFAULT_JWT_SECRET) {
  console.warn("WARNING: Using default JWT_SECRET in non-production mode.");
}
if (!IS_PROD_LIKE && !process.env.WEBHOOK_SECRET) {
  console.warn(
    "WARNING: WEBHOOK_SECRET not set in env; using local default (dev-webhook-secret). Matches npm run test:e2e signing."
  );
}
if (IS_PROD_LIKE && !ALLOW_PUBLIC_REGISTRATION) {
  console.warn(
    "INFO: Public self-service registration is OFF (ALLOW_PUBLIC_REGISTRATION unset or 0). Provision accounts with: npm run provision:user (see backend/README.md)."
  );
}

module.exports = {
  IS_PROD_LIKE,
  ALLOW_PUBLIC_REGISTRATION,
  PORT,
  DEFAULT_JWT_SECRET,
  JWT_SECRET,
  WEBHOOK_SECRET,
  GITHUB_WEBHOOK_SECRET,
  GITHUB_APP_ID,
  GITHUB_APP_SLUG,
  GITHUB_APP_PRIVATE_KEY,
  GITHUB_APP_INSTALL_URL,
  PUBLIC_APP_URL,
  BCRYPT_ROUNDS,
  LOGIN_RATE_LIMIT_PER_MINUTE,
  ENABLE_THRESHOLD_SUGGESTIONS,
  ENABLE_THRESHOLD_SUGGESTIONS_LLM,
  ENABLE_ASSISTIVE_LLM,
  AI_CALL_TIMEOUT_MS,
  AI_CALL_RETRIES,
  AI_PROVIDER,
  AI_MODEL,
  AI_PROVIDER_API_KEY,
  DEFAULT_COLLECTION_WINDOW_MINUTES,
  WEBHOOK_RATE_LIMIT_PER_MINUTE,
  ALLOWED_RELEASE_TYPES,
  AI_SIGNAL_IDS,
  AI_SIGNAL_DEFINITIONS,
  SECURITY_SIGNAL_IDS,
  SECURITY_SIGNAL_DEFINITIONS,
  SIGNAL_ALIAS_MAP,
  AUTH_COOKIE_NAME,
  CSRF_COOKIE_NAME,
  COOKIE_MAX_AGE_MS,
  REDIS_URL,
  API_REPLICA_COUNT,
  REQUIRE_DISTRIBUTED_RATE_LIMITS,
  OUTBOX_MODE,
  AUDIT_ANCHOR_URL,
  INTERNAL_WORKSPACE_VIEWER_EMAILS,
  isInternalWorkspaceViewerEmail,
  SUPABASE_JWT_SECRET,
  ENCRYPTION_MASTER_KEY: ENCRYPTION_MASTER_KEY_RAW,
  CERT_SIGNING_KEY,
  CERT_ED25519_PRIVATE_KEY,
  CERT_ED25519_PUBLIC_KEY_PEM
};
