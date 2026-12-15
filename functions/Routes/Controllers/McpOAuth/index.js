const crypto = require("crypto");
const express = require("express");
const jwt = require("jsonwebtoken");
const { app, functions } = require("../../../setup");

// A minimal single-owner OAuth 2.1 authorization server for the hosted MCP
// endpoint, so hosts that only connect over OAuth (Gemini custom apps,
// claude.ai connectors) can use it. Clients register themselves (RFC 7591),
// PKCE S256 is required, and approving a client means typing the owner's
// `mcp.key` on the consent page.
//
// Stateless: client ids, authorization codes and tokens are signed JWTs, so
// nothing is stored. Setting or changing `mcp.oauth_secret` revokes every
// grant without touching the static key JARVIS uses.

const CODE_TTL = 300;
const ACCESS_TTL = 3600;
const REFRESH_TTL = 90 * 24 * 3600;
const AUTH_METHODS = ["none", "client_secret_post", "client_secret_basic"];
const SCOPES = ["mcp"];

const mcpConfig = () => functions.config().mcp || {};

const signingKey = () => {
  const { key, oauth_secret: secret } = mcpConfig();
  if (secret) return secret;
  if (!key) return null;
  return crypto.createHmac("sha256", key).update("qrganize-mcp-oauth").digest("hex");
};

const sha256 = (value) => crypto.createHash("sha256").update(String(value)).digest();
const hashId = (value) => sha256(value).toString("base64url");
const safeEqual = (a, b) => crypto.timingSafeEqual(sha256(a || ""), sha256(b || ""));
const clientSecret = (clientId) =>
  crypto.createHmac("sha256", signingKey()).update(`secret:${clientId}`).digest("base64url");

const sign = (typ, claims, ttl) =>
  jwt.sign({ ...claims, typ }, signingKey(), ttl ? { algorithm: "HS256", expiresIn: ttl } : { algorithm: "HS256" });

const verify = (typ, token) => {
  const key = signingKey();
  if (!key || !token) return null;
  try {
    const payload = jwt.verify(String(token), key, { algorithms: ["HS256"] });
    return payload.typ === typ ? payload : null;
  } catch (error) {
    return null;
  }
};

// Behind a Firebase Hosting rewrite the request arrives at the root of the
// hosting domain; called directly it lives under the function name (/app).
const baseUrl = (req) => {
  const host = String(req.get("x-forwarded-host") || req.get("host")).split(",")[0].trim();
  return host.endsWith("cloudfunctions.net") ? `https://${host}/app` : `https://${host}`;
};

const isAllowedRedirect = (uri) => {
  try {
    const url = new URL(uri);
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  } catch (error) {
    return false;
  }
};

const oauthError = (res, status, error, description) =>
  res.status(status).set("Cache-Control", "no-store").json({ error, error_description: description });

const redirectWith = (res, uri, params) => {
  const url = new URL(uri);
  for (const [name, value] of Object.entries(params)) {
    if (value) url.searchParams.set(name, value);
  }
  res.redirect(302, url.toString());
};

const escapeHtml = (value) => String(value || "").replace(/[&<>"']/g, (c) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;",
})[c]);

// ---- discovery --------------------------------------------------------------
const resourceMetadata = (req, res) => {
  const base = baseUrl(req);
  res.json({
    resource: `${base}/api/mcp`,
    authorization_servers: [base],
    bearer_methods_supported: ["header"],
    scopes_supported: SCOPES,
    resource_name: "QRganize",
  });
};

const serverMetadata = (req, res) => {
  const base = baseUrl(req);
  res.json({
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: AUTH_METHODS,
    scopes_supported: SCOPES,
  });
};

app.get([
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/api/mcp",
], resourceMetadata);
app.get([
  "/.well-known/oauth-authorization-server",
  "/.well-known/openid-configuration",
], serverMetadata);

// ---- dynamic client registration (RFC 7591) ---------------------------------
app.post("/oauth/register", (req, res) => {
  if (!signingKey()) return oauthError(res, 503, "temporarily_unavailable", "OAuth is not configured.");
  const body = req.body || {};
  const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
  if (!redirectUris.length || !redirectUris.every(isAllowedRedirect)) {
    return oauthError(res, 400, "invalid_redirect_uri", "redirect_uris must be https (or http on localhost).");
  }
  const method = body.token_endpoint_auth_method || "client_secret_basic";
  if (!AUTH_METHODS.includes(method)) {
    return oauthError(res, 400, "invalid_client_metadata", `Unsupported token_endpoint_auth_method: ${method}`);
  }
  const name = String(body.client_name || "MCP client").slice(0, 100);
  const clientId = sign("client", { r: redirectUris, n: name, a: method });
  const client = {
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: name,
    redirect_uris: redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: method,
  };
  if (method !== "none") {
    client.client_secret = clientSecret(clientId);
    client.client_secret_expires_at = 0;
  }
  return res.status(201).set("Cache-Control", "no-store").json(client);
});

// ---- authorization endpoint -------------------------------------------------
// Returns { fatal } for problems that must not redirect (unknown client or
// redirect address), { error } for ones reported back to the client, or the
// validated request.
const readAuthRequest = (params) => {
  const client = verify("client", params.client_id);
  if (!client) return { fatal: "Unknown client. Remove the app in your assistant and add it again." };
  const redirectUri = params.redirect_uri || (client.r.length === 1 ? client.r[0] : null);
  if (!redirectUri || !client.r.includes(redirectUri)) {
    return { fatal: "This redirect address isn't registered for the client." };
  }
  const request = {
    client,
    clientId: params.client_id,
    redirectUri,
    state: params.state,
    scope: params.scope,
    resource: params.resource,
    codeChallenge: params.code_challenge,
  };
  if (params.response_type !== "code") return { ...request, error: "unsupported_response_type" };
  if (!params.code_challenge || params.code_challenge_method !== "S256") {
    return { ...request, error: "invalid_request", description: "PKCE with S256 is required." };
  }
  return request;
};

const consentPage = (params, request, message) => {
  const hidden = ["response_type", "client_id", "redirect_uri", "state", "scope", "resource",
    "code_challenge", "code_challenge_method"]
    .filter((name) => params[name])
    .map((name) => `<input type="hidden" name="${name}" value="${escapeHtml(params[name])}">`)
    .join("");
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect to QRganize</title>
<style>
body{font-family:system-ui,sans-serif;max-width:420px;margin:48px auto;padding:0 16px;color:#222}
h1{font-size:1.3rem}.muted{color:#666;font-size:.9rem}.error{color:#b00020}
input[type=password]{width:100%;padding:10px;margin:8px 0 16px;box-sizing:border-box;font-size:1rem}
button{padding:10px 18px;font-size:1rem;margin-right:8px;cursor:pointer}
</style></head><body>
<h1>Connect <strong>${escapeHtml(request.client.n)}</strong> to QRganize?</h1>
<p>It will be able to read and change your inventory, containers, areas and shopping list.</p>
<p class="muted">After you approve, you go back to ${escapeHtml(new URL(request.redirectUri).host)}.</p>
${message ? `<p class="error">${escapeHtml(message)}</p>` : ""}
<form method="post" action="authorize">${hidden}
<label>Owner key (the MCP key)<input type="password" name="owner_key" autocomplete="current-password" autofocus></label>
<button type="submit" name="decision" value="approve">Approve</button>
<button type="submit" name="decision" value="deny">Deny</button>
</form></body></html>`;
};

app.get("/oauth/authorize", (req, res) => {
  const request = readAuthRequest(req.query);
  if (request.fatal) return res.status(400).send(escapeHtml(request.fatal));
  if (request.error) {
    return redirectWith(res, request.redirectUri, {
      error: request.error, error_description: request.description, state: request.state,
    });
  }
  return res.set("Cache-Control", "no-store").send(consentPage(req.query, request));
});

app.post("/oauth/authorize", express.urlencoded({ extended: false }), (req, res) => {
  const params = req.body || {};
  const request = readAuthRequest(params);
  if (request.fatal) return res.status(400).send(escapeHtml(request.fatal));
  if (request.error) {
    return redirectWith(res, request.redirectUri, {
      error: request.error, error_description: request.description, state: request.state,
    });
  }
  if (params.decision !== "approve") {
    return redirectWith(res, request.redirectUri, { error: "access_denied", state: request.state });
  }
  if (!safeEqual(params.owner_key, mcpConfig().key)) {
    return res.status(401).set("Cache-Control", "no-store")
      .send(consentPage(params, request, "That key is not right."));
  }
  const code = sign("code", {
    c: hashId(request.clientId),
    u: request.redirectUri,
    ch: request.codeChallenge,
    s: request.scope,
  }, CODE_TTL);
  return redirectWith(res, request.redirectUri, { code, state: request.state, iss: baseUrl(req) });
});

// ---- token endpoint ---------------------------------------------------------
const clientCredentials = (req) => {
  const basic = /^Basic\s+(.+)$/i.exec(req.get("authorization") || "");
  if (basic) {
    const decoded = Buffer.from(basic[1], "base64").toString();
    const colon = decoded.indexOf(":");
    if (colon > 0) {
      return {
        id: decodeURIComponent(decoded.slice(0, colon)),
        secret: decodeURIComponent(decoded.slice(colon + 1)),
      };
    }
  }
  return { id: req.body.client_id, secret: req.body.client_secret };
};

const issueTokens = (clientId, scope) => {
  const claims = { c: hashId(clientId), s: scope };
  const tokens = {
    access_token: sign("access", claims, ACCESS_TTL),
    token_type: "Bearer",
    expires_in: ACCESS_TTL,
    refresh_token: sign("refresh", claims, REFRESH_TTL),
  };
  if (scope) tokens.scope = scope;
  return tokens;
};

const pkceMatches = (verifier, challenge) =>
  !!verifier && sha256(verifier).toString("base64url") === challenge;

app.post("/oauth/token", express.urlencoded({ extended: false }), (req, res) => {
  if (!signingKey()) return oauthError(res, 503, "temporarily_unavailable", "OAuth is not configured.");
  const body = req.body || {};
  const credentials = clientCredentials(req);
  const client = verify("client", credentials.id);
  if (!client) return oauthError(res, 401, "invalid_client", "Unknown client.");
  if (client.a !== "none" || credentials.secret) {
    if (!safeEqual(credentials.secret, clientSecret(credentials.id))) {
      return oauthError(res, 401, "invalid_client", "Client authentication failed.");
    }
  }

  if (body.grant_type === "authorization_code") {
    const code = verify("code", body.code);
    if (!code || code.c !== hashId(credentials.id)) {
      return oauthError(res, 400, "invalid_grant", "The code is invalid or expired.");
    }
    if (body.redirect_uri && body.redirect_uri !== code.u) {
      return oauthError(res, 400, "invalid_grant", "redirect_uri does not match.");
    }
    if (!pkceMatches(body.code_verifier, code.ch)) {
      return oauthError(res, 400, "invalid_grant", "PKCE verification failed.");
    }
    return res.set("Cache-Control", "no-store").json(issueTokens(credentials.id, code.s));
  }

  if (body.grant_type === "refresh_token") {
    const refresh = verify("refresh", body.refresh_token);
    if (!refresh || refresh.c !== hashId(credentials.id)) {
      return oauthError(res, 400, "invalid_grant", "The refresh token is invalid or expired.");
    }
    return res.set("Cache-Control", "no-store").json(issueTokens(credentials.id, refresh.s));
  }

  return oauthError(res, 400, "unsupported_grant_type", `Unsupported grant_type: ${body.grant_type}`);
});

// ---- used by the MCP endpoint -----------------------------------------------
const isAccessToken = (authorization) => {
  const match = /^Bearer\s+(.+)$/i.exec(authorization || "");
  return !!(match && verify("access", match[1]));
};

const authChallenge = (req) =>
  `Bearer resource_metadata="${baseUrl(req)}/.well-known/oauth-protected-resource"`;

module.exports = { isAccessToken, authChallenge };
