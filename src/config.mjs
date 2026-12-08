import path from "node:path";

/**
 * Load runtime configuration from environment variables with safe defaults.
 */
export function loadConfig(env = process.env) {
  const uiPort = Number.parseInt(env.UI_PORT || "8089", 10);
  const proxyPort = Number.parseInt(env.PROXY_PORT || "8091", 10);
  const dataDir = path.resolve(env.DATA_DIR || "/data");
  const rawAuthMode = String(env.AUTH_MODE || "password").trim().toLowerCase();
  const authMode = rawAuthMode === "proxy" ? "proxy" : "password";

  return {
    uiHost: String(env.UI_HOST || "0.0.0.0").trim(),
    uiPort: Number.isInteger(uiPort) && uiPort > 0 ? uiPort : 8089,
    proxyHost: String(env.PROXY_HOST || "0.0.0.0").trim(),
    proxyPort: Number.isInteger(proxyPort) && proxyPort > 0 ? proxyPort : 8091,
    dataDir,
    stateFile: path.join(dataDir, "relay-state.json"),
    vaultKeyFile: path.join(dataDir, "vault.key"),
    authMode,
    authPassword: String(env.AUTH_PASSWORD || ""),
    sessionSecret: String(env.SESSION_SECRET || ""),
    agyBinaryPath: String(env.AGY_BINARY_PATH || "/opt/agy").trim(),
    oauthClientId: String(env.OAUTH_CLIENT_ID || "").trim(),
    oauthClientSecret: String(env.OAUTH_CLIENT_SECRET || "").trim(),
    upstreamHost: String(env.UPSTREAM_HOST || "daily-cloudcode-pa.googleapis.com").trim(),
    fallbackHost: String(env.FALLBACK_HOST || "cloudcode-pa.googleapis.com").trim(),
    clientVersion: String(env.CLIENT_VERSION || "1.5.24").trim(),
    requestTimeoutMs: Math.max(5000, Number.parseInt(env.REQUEST_TIMEOUT_MS || "180000", 10) || 180000),
    probeConcurrency: Math.max(1, Number.parseInt(env.PROBE_CONCURRENCY || "2", 10) || 2)
  };
}
