import { loadConfig } from "./config.mjs";
import { createVaultStore } from "./vault.mjs";
import { resolveOAuthClient } from "./oauth-elf.mjs";
import { startProxyServer } from "./cloudcode-proxy.mjs";
import { startApiServer } from "./api.mjs";
import { probeAccountQuota } from "./quota-probe.mjs";

const config = loadConfig();
const store = createVaultStore(config);
const oauthClient = resolveOAuthClient(config);

console.log(
  `[boot] antigravity-relay-server starting (auth=${config.authMode}, oauthReady=${Boolean(oauthClient.clientId && oauthClient.clientSecret)})`
);

const proxyRef = startProxyServer(config, store);
const apiServer = startApiServer(config, store, proxyRef);

// Refresh stale cached quotas asynchronously on boot
const accountIds = Object.keys(store.getState().accounts || {});
if (accountIds.length > 0) {
  (async () => {
    for (const id of accountIds) {
      await probeAccountQuota(config, store, id).catch(() => {});
    }
  })();
}

const shutdown = () => {
  apiServer.close(() => {});
  proxyRef.server.close(() => {});
  setTimeout(() => process.exit(0), 500).unref();
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
