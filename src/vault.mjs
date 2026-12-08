import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const ENC_PREFIX = "aes256gcm:";

function ensureDataDir(dataDir) {
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  }
}

function loadOrCreateVaultKey(keyFile) {
  ensureDataDir(path.dirname(keyFile));
  if (fs.existsSync(keyFile)) {
    const raw = fs.readFileSync(keyFile, "utf8").trim();
    const buf = Buffer.from(raw, "hex");
    if (buf.length === 32) return buf;
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(keyFile, key.toString("hex") + "\n", { mode: 0o600 });
  try {
    fs.chmodSync(keyFile, 0o600);
  } catch {}
  return key;
}

export function encryptSecret(plaintext, key) {
  const str = typeof plaintext === "string" ? plaintext : JSON.stringify(plaintext);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(str, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENC_PREFIX}${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("hex")}`;
}

export function decryptSecret(payload, key) {
  if (!payload) return null;
  if (typeof payload === "object") return payload;
  const s = String(payload);
  if (!s.startsWith(ENC_PREFIX)) {
    try {
      return JSON.parse(s);
    } catch {
      return null;
    }
  }
  const parts = s.slice(ENC_PREFIX.length).split(":");
  if (parts.length !== 3) return null;
  const iv = Buffer.from(parts[0], "hex");
  const tag = Buffer.from(parts[1], "hex");
  const data = Buffer.from(parts[2], "hex");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const out = Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
  return JSON.parse(out);
}

function createDefaultState() {
  return {
    version: 1,
    accounts: {},
    routing: {
      defaultPolicy: "auto_poll",
      tierFallbackToAny: true,
      autoRetryOnTransientError: true,
      lowQuotaThresholdPct: 5,
      models: {}
    },
    meta: {
      dynamicModelRegistry: {
        labelToSlug: {},
        placeholderToSlug: {},
        placeholderToFamily: {},
        clientCatalog: []
      },
      quotaExhaustedByAccount: {}
    }
  };
}

/**
 * Thread-safe in-memory state + AES-256-GCM atomic disk store.
 */
export function createVaultStore(config) {
  const vaultKey = loadOrCreateVaultKey(config.vaultKeyFile);
  let state = createDefaultState();

  const load = () => {
    ensureDataDir(config.dataDir);
    if (!fs.existsSync(config.stateFile)) {
      return state;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(config.stateFile, "utf8"));
      const base = createDefaultState();
      state = {
        ...base,
        ...parsed,
        routing: { ...base.routing, ...(parsed.routing || {}), models: { ...(parsed.routing?.models || {}) } },
        meta: {
          ...base.meta,
          ...(parsed.meta || {}),
          dynamicModelRegistry: {
            ...base.meta.dynamicModelRegistry,
            ...(parsed.meta?.dynamicModelRegistry || {})
          },
          quotaExhaustedByAccount: { ...(parsed.meta?.quotaExhaustedByAccount || {}) }
        }
      };
      delete state.routing.activeAccountId;
      for (const [m, spec] of Object.entries(state.routing.models)) {
        if (spec === "follow_current") state.routing.models[m] = "auto_poll";
      }
      for (const [id, acc] of Object.entries(state.accounts || {})) {
        if (!acc || typeof acc !== "object") continue;
        acc.id = acc.id || id;
        delete acc.alias;
        if (acc.encryptedToken) {
          try {
            acc.storedToken = decryptSecret(acc.encryptedToken, vaultKey);
          } catch {
            acc.storedToken = null;
          }
        }
      }
    } catch {
      state = createDefaultState();
    }
    return state;
  };

  const save = () => {
    ensureDataDir(config.dataDir);
    const serializable = {
      version: state.version,
      accounts: {},
      routing: state.routing,
      meta: state.meta
    };
    for (const [id, acc] of Object.entries(state.accounts || {})) {
      if (!acc || typeof acc !== "object") continue;
      const copy = { ...acc };
      if (copy.storedToken) {
        copy.encryptedToken = encryptSecret(copy.storedToken, vaultKey);
        delete copy.storedToken;
      }
      serializable.accounts[id] = copy;
    }
    const tmp = `${config.stateFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(serializable, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, config.stateFile);
    try {
      fs.chmodSync(config.stateFile, 0o600);
    } catch {}
  };

  load();

  return {
    getState: () => state,
    save,
    getVaultKey: () => vaultKey
  };
}
