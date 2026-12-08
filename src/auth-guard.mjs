import crypto from "node:crypto";

const COOKIE_NAME = "agy_relay_session";

function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function timingSafeEqualStr(a, b) {
  const ab = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

/**
 * Dual-mode authentication guard: "proxy" trusts upstream reverse proxy (Authentik/Authelia);
 * "password" enforces HMAC-SHA256 signed HttpOnly session cookies.
 */
export function createAuthGuard(config, vaultKey) {
  let effectivePassword = config.authPassword;
  if (config.authMode === "password" && !effectivePassword) {
    effectivePassword = crypto.randomBytes(12).toString("base64url");
    console.warn(
      `[auth-guard] AUTH_MODE=password with empty AUTH_PASSWORD! Generated ephemeral password for this boot: ${effectivePassword}`
    );
  }
  const secret = config.sessionSecret
    ? crypto.createHash("sha256").update(config.sessionSecret).digest()
    : crypto.createHmac("sha256", vaultKey).update("session-signing").digest();

  const signToken = (expMs) => {
    const payload = Buffer.from(JSON.stringify({ exp: expMs })).toString("base64url");
    const sig = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
    return `${payload}.${sig}`;
  };

  const verifyToken = (token) => {
    if (!token || !token.includes(".")) return false;
    const [payload, sig] = token.split(".", 2);
    const expected = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
    if (!timingSafeEqualStr(sig, expected)) return false;
    try {
      const obj = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
      return Number(obj.exp || 0) > Date.now();
    } catch {
      return false;
    }
  };

  return {
    mode: config.authMode,
    isAuthenticated(req) {
      if (config.authMode === "proxy") return true;
      const cookies = parseCookies(req.headers.cookie);
      return verifyToken(cookies[COOKIE_NAME]);
    },
    attemptLogin(password) {
      if (config.authMode === "proxy") return { ok: true, cookie: "" };
      if (!timingSafeEqualStr(password, effectivePassword)) {
        return { ok: false, cookie: "" };
      }
      const maxAgeSec = 7 * 24 * 3600;
      const tok = signToken(Date.now() + maxAgeSec * 1000);
      const cookie = `${COOKIE_NAME}=${encodeURIComponent(tok)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}`;
      return { ok: true, cookie };
    },
    logoutCookie() {
      return `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
    }
  };
}
