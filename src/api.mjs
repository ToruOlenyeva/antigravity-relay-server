import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAuthGuard } from "./auth-guard.mjs";
import { createPkceAuthSession, exchangeOAuthCode, resolveOAuthClient } from "./oauth-elf.mjs";
import { probeAccountQuota, syncPoolSubTiers } from "./quota-probe.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, "../web");
const ASSETS_DIR = path.resolve(__dirname, "../assets");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8"
};

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > 256 * 1024) reject(new Error("Request body too large"));
      else chunks.push(c);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        const obj = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve(obj && typeof obj === "object" ? obj : {});
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data, extraHeaders = {}) {
  const buf = Buffer.from(JSON.stringify(data), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": buf.length,
    "Cache-Control": "no-store",
    ...extraHeaders
  });
  res.end(buf);
}

function sanitizeAccountForUi(acc) {
  return {
    id: acc.id,
    email: acc.email || acc.id,
    tierCode: acc.tierCode || "Unknown",
    tierName: acc.tierName || "Unknown",
    tierSubCode: acc.tierSubCode || "",
    paidProRestricted: Boolean(acc.paidProRestricted),
    hasArgonAccess: Boolean(acc.hasArgonAccess),
    authExpired: Boolean(acc.authExpired),
    routeBlockedUntil: acc.routeBlockedUntil || 0,
    lastProbeError: acc.lastProbeError || null,
    lastTokenRefreshError: acc.lastTokenRefreshError || null,
    quotaExhaustedByModel: acc.quotaExhaustedByModel || null,
    cachedQuota: acc.cachedQuota || null,
    savedAt: acc.savedAt || ""
  };
}

export function collectPoolAvailableModels(state) {
  const map = new Map();
  for (const acc of Object.values(state.accounts || {})) {
    for (const m of acc.cachedQuota?.availableModels || []) {
      const key = m.label || m.modelId;
      if (!key || map.has(key)) continue;
      map.set(key, { label: key, modelId: m.modelId || key });
    }
  }
  return Array.from(map.values());
}

/**
 * Starts the HTTP UI + Management API server on UI_PORT (default 8089).
 */
export function startApiServer(config, store, proxyRef) {
  const guard = createAuthGuard(config, store.getVaultKey());
  const oauthSessions = new Map();

  const pruneOAuthSessions = () => {
    const now = Date.now();
    for (const [id, s] of oauthSessions.entries()) {
      if (now - s.createdAt > 600000) oauthSessions.delete(id);
    }
  };

  const upsertTokenAccount = async (tokenObj) => {
    const email = String(tokenObj?.id_token_email || "").trim();
    if (!email || !tokenObj?.token?.access_token) {
      throw new Error("Invalid token payload: missing id_token_email or token.access_token");
    }
    const state = store.getState();
    const existing = state.accounts[email] || {};
    state.accounts[email] = {
      ...existing,
      id: email,
      email,
      authExpired: false,
      savedAt: existing.savedAt || new Date().toISOString(),
      storedToken: tokenObj
    };
    delete state.accounts[email].alias;
    delete state.accounts[email].lastProbeError;
    delete state.accounts[email].routeBlockedUntil;
    delete state.accounts[email].lastTokenRefreshError;
    store.save();
    await probeAccountQuota(config, store, email).catch(() => {});
    return state.accounts[email];
  };

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = u.pathname;

    if (req.method === "GET" && pathname === "/api/health") {
      const oauth = resolveOAuthClient(config);
      return sendJson(res, 200, {
        ok: true,
        authMode: guard.mode,
        oauthReady: Boolean(oauth.clientId && oauth.clientSecret),
        proxy: proxyRef.getStats()
      });
    }

    if (req.method === "POST" && pathname === "/api/auth/login") {
      try {
        const body = await readJsonBody(req);
        const result = guard.attemptLogin(String(body.password || ""));
        if (!result.ok) return sendJson(res, 401, { ok: false, error: "Invalid password" });
        const headers = result.cookie ? { "Set-Cookie": result.cookie } : {};
        return sendJson(res, 200, { ok: true }, headers);
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    if (req.method === "POST" && pathname === "/api/auth/logout") {
      return sendJson(res, 200, { ok: true }, { "Set-Cookie": guard.logoutCookie() });
    }

    if (pathname.startsWith("/api/") && !guard.isAuthenticated(req)) {
      return sendJson(res, 401, { ok: false, error: "Unauthorized", authRequired: true });
    }

    if ((req.method === "GET" || req.method === "HEAD") && !pathname.startsWith("/api/")) {
      const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
      const isAsset = rel.startsWith("assets/");
      const base = isAsset ? ASSETS_DIR : WEB_DIR;
      const cleanRel = isAsset ? rel.slice("assets/".length) : rel;
      const fullPath = path.resolve(base, cleanRel);
      if (!fullPath.startsWith(base + path.sep) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const ext = path.extname(fullPath).toLowerCase();
      const buf = fs.readFileSync(fullPath);
      res.writeHead(200, {
        "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
        "Content-Length": buf.length,
        "Cache-Control": "no-store"
      });
      res.end(req.method === "HEAD" ? undefined : buf);
      return;
    }

    try {
      const state = store.getState();

      if (req.method === "GET" && pathname === "/api/status") {
        const force = u.searchParams.get("force") === "1";
        if (force) {
          const ids = Object.keys(state.accounts || {});
          for (let i = 0; i < ids.length; i += config.probeConcurrency) {
            await Promise.all(ids.slice(i, i + config.probeConcurrency).map((id) => probeAccountQuota(config, store, id)));
          }
          syncPoolSubTiers(state);
          store.save();
        }
        const proxyStats = proxyRef.getStats();
        const accounts = Object.values(state.accounts || {}).map((acc) => sanitizeAccountForUi(acc));
        return sendJson(res, 200, {
          ok: true,
          authMode: guard.mode,
          authenticated: guard.isAuthenticated(req),
          proxyPort: config.proxyPort,
          proxyOnline: true,
          proxyStats,
          lastProxyHit: proxyStats.lastProxyHit || null,
          recentProxyErrors: Array.isArray(proxyStats.recentProxyErrors) ? proxyStats.recentProxyErrors : [],
          oauthReady: Boolean(resolveOAuthClient(config).clientId),
          accounts,
          availableModels: collectPoolAvailableModels(state),
          routing: state.routing
        });
      }

      const body = req.method === "POST" ? await readJsonBody(req) : {};

      if (req.method === "POST" && pathname === "/api/oauth/start") {
        pruneOAuthSessions();
        const sess = createPkceAuthSession(config);
        oauthSessions.set(sess.sessionId, sess);
        return sendJson(res, 200, { ok: true, sessionId: sess.sessionId, authUrl: sess.authUrl });
      }

      if (req.method === "POST" && pathname === "/api/oauth/submit") {
        pruneOAuthSessions();
        const sess = oauthSessions.get(String(body.sessionId || ""));
        if (!sess) return sendJson(res, 400, { ok: false, error: "OAuth session expired or invalid" });
        const tokenObj = await exchangeOAuthCode(config, sess, String(body.code || ""));
        oauthSessions.delete(sess.sessionId);
        const acc = await upsertTokenAccount(tokenObj);
        return sendJson(res, 200, { ok: true, account: sanitizeAccountForUi(acc) });
      }

      if (req.method === "POST" && pathname === "/api/oauth/cancel") {
        oauthSessions.delete(String(body.sessionId || ""));
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === "POST" && pathname === "/api/accounts/import") {
        const acc = await upsertTokenAccount(body.tokenObj);
        return sendJson(res, 200, { ok: true, account: sanitizeAccountForUi(acc) });
      }

      if (req.method === "POST" && pathname === "/api/accounts/delete") {
        const id = String(body.id || "").trim();
        delete state.accounts[id];
        for (const [m, spec] of Object.entries(state.routing.models || {})) {
          if (spec === `account:${id}`) delete state.routing.models[m];
        }
        store.save();
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === "POST" && pathname === "/api/accounts/probe") {
        const id = String(body.id || "").trim();
        if (id && state.accounts[id]) {
          await probeAccountQuota(config, store, id);
        } else {
          for (const accId of Object.keys(state.accounts || {})) {
            await probeAccountQuota(config, store, accId);
          }
        }
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === "POST" && pathname === "/api/routing") {
        if (typeof body.tierFallbackToAny === "boolean") state.routing.tierFallbackToAny = body.tierFallbackToAny;
        if (typeof body.autoRetryOnTransientError === "boolean") {
          state.routing.autoRetryOnTransientError = body.autoRetryOnTransientError;
        }
        if (body.modelId !== undefined) {
          const modelId = String(body.modelId || "").trim();
          const rawSpec = String(body.targetSpec || "auto_poll").trim();
          const targetSpec = rawSpec === "follow_current" ? "auto_poll" : rawSpec;
          if (modelId) state.routing.models[modelId] = targetSpec;
        }
        store.save();
        return sendJson(res, 200, { ok: true, routing: state.routing });
      }

      return sendJson(res, 404, { ok: false, error: "Not found" });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err?.message || "Internal error" });
    }
  });

  server.listen(config.uiPort, config.uiHost, () => {
    console.log(`[ui] Management console listening on http://${config.uiHost}:${config.uiPort}`);
  });

  return server;
}
