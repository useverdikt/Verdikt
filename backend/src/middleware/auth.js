"use strict";

const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const {
  JWT_SECRET,
  IS_PROD_LIKE,
  AUTH_COOKIE_NAME,
  CSRF_COOKIE_NAME,
  COOKIE_MAX_AGE_MS,
  isInternalWorkspaceViewerEmail
} = require("../config");
const { queryOne } = require("../database");
const { getUserRowForAuthById } = require("../services/authUserLookup");
const { authenticateApiKey, KEY_PREFIX } = require("../services/apiKeys");
const { userHasWorkspaceAccess, getEffectiveRoleForWorkspace } = require("../services/workspaceMembers");
const { runWithAuditContext } = require("../lib/auditContext");
const { resolveAgentSessionForApiKey } = require("../services/agentSession");
const { sendError } = require("../lib/apiError");
const COOKIE_DOMAIN = (process.env.COOKIE_DOMAIN || "").trim();

/** Roles allowed to approve certification overrides (server-side; product UI aligns with VP Engineering). */
const OVERRIDE_APPROVER_ROLES = new Set(["vp_engineering", "cto", "org_admin"]);

function sessionPwdAt(userRow) {
  return userRow.password_changed_at || userRow.created_at || "";
}

function signToken(userRow, extra = {}) {
  const payload = {
    sub: userRow.id,
    ws: userRow.workspace_id,
    email: userRow.email,
    role: userRow.role,
    pwd_at: sessionPwdAt(userRow)
  };
  if (extra.csrf) payload.csrf = extra.csrf;
  return jwt.sign(payload, JWT_SECRET, { expiresIn: "7d", algorithm: "HS256" });
}

function publicUser(row) {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    workspace_id: row.workspace_id,
    role: row.role
  };
}

function cookieOpts(httpOnly) {
  // Cross-origin deployment (frontend on Vercel, API on Railway) requires
  // sameSite: "none" + secure: true so browsers accept Set-Cookie cross-site.
  // In local dev (IS_PROD_LIKE=false) keep "lax" so http:// works without HTTPS.
  const opts = {
    httpOnly,
    secure: IS_PROD_LIKE,
    sameSite: IS_PROD_LIKE ? "none" : "lax",
    path: "/",
    maxAge: COOKIE_MAX_AGE_MS
  };
  if (COOKIE_DOMAIN) opts.domain = COOKIE_DOMAIN;
  return opts;
}

function setAuthCookies(res, userRow) {
  const csrf = crypto.randomBytes(32).toString("hex");
  const token = signToken(userRow, { csrf });
  res.cookie(AUTH_COOKIE_NAME, token, cookieOpts(true));
  // CSRF cookie must be readable by JS — sameSite "none" in prod, "strict" in dev
  res.cookie(CSRF_COOKIE_NAME, csrf, { ...cookieOpts(false), sameSite: IS_PROD_LIKE ? "none" : "strict" });
  return { token, csrf };
}

function clearAuthCookies(res) {
  const clearOpts = { path: "/" };
  if (COOKIE_DOMAIN) clearOpts.domain = COOKIE_DOMAIN;
  res.clearCookie(AUTH_COOKIE_NAME, clearOpts);
  res.clearCookie(CSRF_COOKIE_NAME, clearOpts);
}

function extractBearerToken(req) {
  const hdr = req.headers.authorization;
  if (hdr && hdr.startsWith("Bearer ")) return hdr.slice(7).trim();
  return null;
}

function continueAuthenticated(req, res, next) {
  const ctx = {
    agentSessionId: req.auth?.agentSessionId || null,
    auth: req.auth || null
  };
  return runWithAuditContext(ctx, () => next());
}

async function authMiddleware(req, res, next) {
  const bearer = extractBearerToken(req);
  if (bearer && bearer.startsWith(KEY_PREFIX)) {
    try {
      const keyRow = await authenticateApiKey(bearer);
      if (!keyRow) {
        return sendError(res, req, 401, "invalid_api_key", { message: "Invalid or revoked API key" });
      }
      req.auth = {
        sub: `apikey:${keyRow.id}`,
        ws: keyRow.workspace_id,
        email: `agent:${keyRow.name}`,
        role: "agent",
        authType: "api_key",
        apiKeyId: keyRow.id,
        apiKeyName: keyRow.name
      };
      const sessionId = await resolveAgentSessionForApiKey(req, keyRow);
      if (sessionId) req.auth.agentSessionId = sessionId;
      return continueAuthenticated(req, res, next);
    } catch (e) {
      console.error("authMiddleware api_key", e);
      return sendError(res, req, 500, "authentication_failed", { message: "Authentication failed" });
    }
  }

  const cookieTok = req.cookies && req.cookies[AUTH_COOKIE_NAME];
  const token = bearer || cookieTok;
  if (!token) {
    return sendError(res, req, 401, "authentication_required", { message: "Authentication required" });
  }
  try {
    const payload = jwt.verify(token, JWT_SECRET, { algorithms: ["HS256"] });
    const row = await getUserRowForAuthById(payload.sub);
    if (!row) return sendError(res, req, 401, "user_not_found", { message: "User not found" });
    if (row.password_changed_at && payload.pwd_at !== row.password_changed_at) {
      return sendError(res, req, 401, "session_expired", { message: "Session expired — sign in again" });
    }
    const effectiveRole =
      (await getEffectiveRoleForWorkspace(row.id, row.workspace_id)) || row.role;
    req.auth = {
      sub: row.id,
      ws: row.workspace_id,
      email: row.email,
      role: effectiveRole,
      authType: "session"
    };
    continueAuthenticated(req, res, next);
  } catch (e) {
    if (e && (e.name === "JsonWebTokenError" || e.name === "TokenExpiredError")) {
      return sendError(res, req, 401, "invalid_token", { message: "Invalid or expired token" });
    }
    console.error("authMiddleware", e);
    return sendError(res, req, 500, "authentication_failed", { message: "Authentication failed" });
  }
}

/** JWT session only — blocks agent API keys from control-plane routes. */
function requireHumanSession(req, res, next) {
  if (req.auth?.authType === "api_key") {
    return sendError(res, req, 403, "human_session_required", {
      message: "This action requires a human session, not an API key"
    });
  }
  next();
}

async function requireWorkspaceMatch(req, res, next) {
  try {
    if (req.auth?.authType === "api_key") {
      if (req.params.workspaceId !== req.auth.ws) {
        return sendError(res, req, 403, "workspace_access_denied", { message: "Workspace access denied" });
      }
      return next();
    }
    const allowed = await userHasWorkspaceAccess(req.auth.sub, req.params.workspaceId);
    if (!allowed && isInternalWorkspaceViewerEmail(req.auth.email)) {
      return next();
    }
    if (!allowed) {
      return sendError(res, req, 403, "workspace_access_denied", { message: "Workspace access denied" });
    }
    const role = await getEffectiveRoleForWorkspace(req.auth.sub, req.params.workspaceId);
    if (role) req.auth.role = role;
    next();
  } catch (e) {
    next(e);
  }
}

async function requireReleaseAccess(req, res, next) {
  try {
    const release = await queryOne("SELECT * FROM releases WHERE id = $1", [req.params.releaseId]);
    if (!release) return sendError(res, req, 404, "release_not_found", { message: "release not found" });
    if (req.auth?.authType === "api_key") {
      if (req.auth.ws !== release.workspace_id) {
        return sendError(res, req, 403, "release_access_denied", { message: "Release access denied" });
      }
      req.releaseRow = release;
      return next();
    }
    const allowed = await userHasWorkspaceAccess(req.auth.sub, release.workspace_id);
    if (!allowed && isInternalWorkspaceViewerEmail(req.auth.email)) {
      req.auth.crossWorkspaceViewer = true;
      req.releaseRow = release;
      return next();
    }
    if (!allowed) {
      return sendError(res, req, 403, "release_access_denied", { message: "Release access denied" });
    }
    const role = await getEffectiveRoleForWorkspace(req.auth.sub, release.workspace_id);
    if (role) req.auth.role = role;
    req.releaseRow = release;
    next();
  } catch (e) {
    next(e);
  }
}

/** Workspace roles that cannot mutate state (mirrors frontend ROLES.canAct). */
const READ_ONLY_ROLES = new Set(["viewer", "engineer"]);

/** Blocks read-only workspace roles from mutating routes (role is DB-authoritative from authMiddleware). */
function requireNonViewer(req, res, next) {
  if (READ_ONLY_ROLES.has(req.auth.role)) {
    return sendError(res, req, 403, "read_only_role", {
      message: "Insufficient permissions (read-only role)"
    });
  }
  next();
}

function requireOverrideApproverRole(req, res, next) {
  if (req.auth?.authType === "api_key") {
    return sendError(res, req, 403, "human_session_required", {
      message: "This action requires a human session, not an API key"
    });
  }
  if (!OVERRIDE_APPROVER_ROLES.has(req.auth.role)) {
    return sendError(res, req, 403, "override_approver_required", {
      message: "Override approval requires VP Engineering, CTO, or org admin role"
    });
  }
  next();
}

/** Restrict workspace membership mutations to org admins. */
function requireOrgAdmin(req, res, next) {
  if (req.auth.role !== "org_admin") {
    return sendError(res, req, 403, "org_admin_required", {
      message: "Organization admin role required for member management"
    });
  }
  next();
}

module.exports = {
  signToken,
  publicUser,
  setAuthCookies,
  clearAuthCookies,
  authMiddleware,
  requireHumanSession,
  requireWorkspaceMatch,
  requireReleaseAccess,
  requireNonViewer,
  requireOverrideApproverRole,
  requireOrgAdmin,
  READ_ONLY_ROLES,
  OVERRIDE_APPROVER_ROLES
};
