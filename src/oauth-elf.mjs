import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";

const CONSUMER_ID_RE = /1071006060591-[\w-]{10,48}\.apps\.googleusercontent\.com/g;
const SECRET_35_RE = /GOCSPX-[A-Za-z0-9_-]{28}/g;
const CLIENT_ID_VALID_RE = /^\d+-[\w-]+\.apps\.googleusercontent\.com$/;
const CLIENT_SECRET_VALID_RE = /^GOCSPX-[A-Za-z0-9_-]{12,64}$/;

export const AGY_OAUTH_SCOPES = [
  "openid",
  "email",
  "profile",
  "https://www.googleapis.com/auth/aicode",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/experimentsandconfigs",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile"
];

export const AGY_REDIRECT_URI = "https://antigravity.google/oauth-callback";

let cachedClient = null;

function parseElf64Sections(fd, fileSize) {
  const ehdr = Buffer.allocUnsafe(64);
  if (fs.readSync(fd, ehdr, 0, 64, 0) < 64) return null;
  if (ehdr[0] !== 0x7f || ehdr[1] !== 0x45 || ehdr[2] !== 0x4c || ehdr[3] !== 0x46 || ehdr[4] !== 2) {
    return null;
  }
  const shoff = Number(ehdr.readBigUInt64LE(40));
  const shentsize = ehdr.readUInt16LE(58);
  const shnum = ehdr.readUInt16LE(60);
  const shstrndx = ehdr.readUInt16LE(62);
  if (!shoff || !shentsize || !shnum || shstrndx >= shnum) return null;

  const shTableSize = shentsize * shnum;
  if (shoff + shTableSize > fileSize) return null;
  const shTable = Buffer.allocUnsafe(shTableSize);
  fs.readSync(fd, shTable, 0, shTableSize, shoff);

  const strOff = Number(shTable.readBigUInt64LE(shstrndx * shentsize + 24));
  const strSize = Number(shTable.readBigUInt64LE(shstrndx * shentsize + 32));
  if (!strOff || strOff + strSize > fileSize) return null;
  const shstr = Buffer.allocUnsafe(strSize);
  fs.readSync(fd, shstr, 0, strSize, strOff);

  const readName = (idx) => {
    const end = shstr.indexOf(0, idx);
    return shstr.toString("ascii", idx, end > idx ? end : Math.min(shstr.length, idx + 64));
  };

  let text = null;
  let rodata = null;
  for (let i = 0; i < shnum; i += 1) {
    const base = i * shentsize;
    const name = readName(shTable.readUInt32LE(base));
    if (name === ".text" || name === ".rodata") {
      const sec = {
        vaddr: Number(shTable.readBigUInt64LE(base + 16)),
        offset: Number(shTable.readBigUInt64LE(base + 24)),
        size: Number(shTable.readBigUInt64LE(base + 32))
      };
      if (name === ".text") text = sec;
      else rodata = sec;
    }
  }
  return text && rodata ? { text, rodata } : null;
}

function collectRodataCandidates(fd, rodata) {
  const idByAddr = new Map();
  const secByAddr = new Map();
  const chunkSize = 4 * 1024 * 1024;
  const overlap = 4096;

  for (let cursor = 0; cursor < rodata.size; cursor += chunkSize - overlap) {
    const len = Math.min(chunkSize, rodata.size - cursor);
    if (len <= 0) break;
    const buf = Buffer.allocUnsafe(len);
    const n = fs.readSync(fd, buf, 0, len, rodata.offset + cursor);
    if (n <= 0) break;
    const ascii = buf.subarray(0, n).toString("latin1");

    CONSUMER_ID_RE.lastIndex = 0;
    let m;
    while ((m = CONSUMER_ID_RE.exec(ascii)) !== null) {
      if (!CLIENT_ID_VALID_RE.test(m[0])) continue;
      const addr = rodata.vaddr + cursor + m.index;
      if (!idByAddr.has(addr)) idByAddr.set(addr, m[0]);
    }

    SECRET_35_RE.lastIndex = 0;
    let sm;
    while ((sm = SECRET_35_RE.exec(ascii)) !== null) {
      if (!CLIENT_SECRET_VALID_RE.test(sm[0])) continue;
      const addr = rodata.vaddr + cursor + sm.index;
      if (!secByAddr.has(addr)) secByAddr.set(addr, sm[0]);
    }

    if (cursor + n >= rodata.size) break;
  }

  return { idByAddr, secByAddr };
}

function findRipRelativePairInText(fd, text, idByAddr, secByAddr) {
  const refs = [];
  const chunkSize = 8 * 1024 * 1024;
  const overlap = 4096;

  for (let cursor = 0; cursor < text.size; cursor += chunkSize - overlap) {
    const len = Math.min(chunkSize, text.size - cursor);
    if (len <= 7) break;
    const buf = Buffer.allocUnsafe(len);
    const n = fs.readSync(fd, buf, 0, len, text.offset + cursor);
    if (n <= 7) break;

    for (let idx = buf.indexOf(0x8d, 1); idx > 0 && idx + 6 <= n; idx = buf.indexOf(0x8d, idx + 1)) {
      const p = idx - 1;
      const rex = buf[p];
      if ((rex !== 0x48 && rex !== 0x4c) || (buf[p + 2] & 0xc7) !== 0x05) continue;
      const target = text.vaddr + cursor + p + 7 + buf.readInt32LE(p + 3);
      if (idByAddr.has(target)) {
        refs.push({ pos: cursor + p, kind: "ID", target });
      } else if (secByAddr.has(target)) {
        refs.push({ pos: cursor + p, kind: "SEC", target });
      }
    }

    if (cursor + n >= text.size) break;
  }

  let bestPair = null;
  let bestDist = 257;
  for (let i = 0; i < refs.length; i += 1) {
    const idRef = refs[i];
    if (idRef.kind !== "ID") continue;
    for (let j = 0; j < refs.length; j += 1) {
      const secRef = refs[j];
      if (secRef.kind !== "SEC") continue;
      const dist = Math.abs(secRef.pos - idRef.pos);
      if (dist <= 256 && dist < bestDist) {
        bestDist = dist;
        bestPair = {
          clientId: idByAddr.get(idRef.target),
          clientSecret: secByAddr.get(secRef.target)
        };
      }
    }
  }
  return bestPair;
}

/**
 * Dynamically extracts consumer OAuth client credentials from mounted binary or env overrides.
 */
export function resolveOAuthClient(config) {
  if (config.oauthClientId && config.oauthClientSecret) {
    return { clientId: config.oauthClientId, clientSecret: config.oauthClientSecret };
  }
  if (cachedClient) return cachedClient;

  const binPath = config.agyBinaryPath;
  if (!binPath || !fs.existsSync(binPath)) {
    return { clientId: "", clientSecret: "" };
  }

  let fd = null;
  try {
    const stat = fs.statSync(binPath);
    fd = fs.openSync(binPath, "r");
    const sections = parseElf64Sections(fd, stat.size);
    if (!sections) return { clientId: "", clientSecret: "" };

    const { idByAddr, secByAddr } = collectRodataCandidates(fd, sections.rodata);
    if (idByAddr.size === 0 || secByAddr.size === 0) {
      return { clientId: "", clientSecret: "" };
    }

    const found = findRipRelativePairInText(fd, sections.text, idByAddr, secByAddr);
    if (found) {
      cachedClient = found;
      return found;
    }
  } catch {
    return { clientId: "", clientSecret: "" };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
  return { clientId: "", clientSecret: "" };
}

function httpsFormPost(urlStr, formParams) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const body = new URLSearchParams(formParams).toString();
    const req = https.request(
      {
        hostname: u.hostname,
        port: 443,
        path: u.pathname + u.search,
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "Content-Length": Buffer.byteLength(body)
        },
        timeout: 15000
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let data = null;
          try {
            data = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode || 0, data, raw: text });
        });
      }
    );
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy(new Error("OAuth request timeout"));
    });
    req.write(body);
    req.end();
  });
}

function fetchGoogleUserEmail(accessToken) {
  return new Promise((resolve) => {
    const req = https.request(
      {
        hostname: "www.googleapis.com",
        port: 443,
        path: "/oauth2/v2/userinfo",
        method: "GET",
        headers: { Authorization: `Bearer ${accessToken}` },
        timeout: 10000
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          try {
            const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            resolve(String(data?.email || "").trim());
          } catch {
            resolve("");
          }
        });
      }
    );
    req.on("error", () => resolve(""));
    req.on("timeout", () => {
      req.destroy();
      resolve("");
    });
    req.end();
  });
}

export function createPkceAuthSession(config) {
  const { clientId } = resolveOAuthClient(config);
  if (!clientId) {
    throw new Error("OAuth client not available. Mount agy binary to /opt/agy or configure OAUTH_CLIENT_ID/OAUTH_CLIENT_SECRET.");
  }
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
  const state = crypto.randomBytes(16).toString("base64url");

  const params = new URLSearchParams({
    access_type: "offline",
    client_id: clientId,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    prompt: "consent",
    redirect_uri: AGY_REDIRECT_URI,
    response_type: "code",
    scope: AGY_OAUTH_SCOPES.join(" "),
    state
  });

  return {
    sessionId: crypto.randomBytes(8).toString("hex"),
    codeVerifier,
    state,
    authUrl: `https://accounts.google.com/o/oauth2/auth?${params.toString()}`,
    createdAt: Date.now()
  };
}

export function extractAuthCodeFromInput(rawInput, expectedState = "") {
  const s = String(rawInput || "").trim();
  if (!s) throw new Error("Empty authorization code or URL.");
  if (/^https?:\/\//i.test(s)) {
    const u = new URL(s);
    const err = u.searchParams.get("error");
    if (err) throw new Error(`Google OAuth returned error: ${err}`);
    const st = u.searchParams.get("state") || "";
    if (expectedState && st && st !== expectedState) {
      throw new Error("OAuth state mismatch. Please generate a fresh login link.");
    }
    const code = u.searchParams.get("code") || "";
    if (!code) throw new Error("Callback URL does not contain a code parameter.");
    return code;
  }
  return s;
}

export async function exchangeOAuthCode(config, session, rawInput) {
  const { clientId, clientSecret } = resolveOAuthClient(config);
  if (!clientId || !clientSecret) {
    throw new Error("OAuth client credentials missing.");
  }
  const code = extractAuthCodeFromInput(rawInput, session.state);
  const resp = await httpsFormPost("https://oauth2.googleapis.com/token", {
    client_id: clientId,
    client_secret: clientSecret,
    code,
    code_verifier: session.codeVerifier,
    grant_type: "authorization_code",
    redirect_uri: AGY_REDIRECT_URI
  });
  if (resp.status !== 200 || !resp.data?.access_token) {
    const msg = resp.data?.error_description || resp.data?.error || resp.raw || `HTTP ${resp.status}`;
    throw new Error(`Token exchange failed: ${msg}`);
  }
  const email = await fetchGoogleUserEmail(resp.data.access_token);
  if (!email) {
    throw new Error("Token acquired, but failed to resolve Google account email.");
  }
  const expiry = new Date(Date.now() + (Number(resp.data.expires_in) || 3599) * 1000).toISOString();
  return {
    auth_method: "consumer",
    id_token_email: email,
    token: {
      access_token: resp.data.access_token,
      refresh_token: resp.data.refresh_token || "",
      token_type: resp.data.token_type || "Bearer",
      expiry,
      refreshedForRt: resp.data.refresh_token || ""
    }
  };
}

export async function refreshOAuthAccessToken(config, refreshToken) {
  const { clientId, clientSecret } = resolveOAuthClient(config);
  if (!clientId || !clientSecret || !refreshToken) {
    const err = new Error("Missing OAuth client or refresh token.");
    err.isAuthExpired = false;
    throw err;
  }
  const resp = await httpsFormPost("https://oauth2.googleapis.com/token", {
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: "refresh_token"
  });
  if (resp.status !== 200 || !resp.data?.access_token) {
    const errCode = String(resp.data?.error || "").toLowerCase();
    const msg = resp.data?.error_description || resp.data?.error || resp.raw || `HTTP ${resp.status}`;
    const err = new Error(`OAuth refresh failed (${resp.status}): ${msg}`);
    err.isAuthExpired = resp.status === 400 && (errCode === "invalid_grant" || /revoked|expired/i.test(msg));
    throw err;
  }
  return resp.data;
}
