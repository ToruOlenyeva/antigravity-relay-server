import https from "node:https";
import zlib from "node:zlib";
import { refreshOAuthAccessToken } from "./oauth-elf.mjs";

const TRUSTED_VALIDATION_DOMAINS = new Set([
  "accounts.google.com",
  "myaccount.google.com",
  "support.google.com",
  "one.google.com",
  "payments.google.com",
  "families.google.com"
]);

const inFlightProbes = new Map();

export function isLegacyDeprecatedModel(labelOrId) {
  const s = String(labelOrId || "").trim();
  return (
    /2[-_.\s]*5|gemini[\s-]*3(?:\.0)?[\s-]*flash\b|gemini[\s-]*3\.5[\s-]*flash[\s-]*lite|gemini[\s-]*3\.1[\s-]*flash|3\.8-flash-tiered|\bsonar\b|chat_|tab_/i.test(s) ||
    /^(gemini\s*(flash|pro)|claude\s*(opus|sonnet)|gpt-oss)$/i.test(s)
  );
}

export function stripModelVariantSuffix(rawLabel) {
  return String(rawLabel || "")
    .replace(/\s*\((Low|Medium|High|XHigh|Extra\s*High|Extra|Max)\)\s*$/i, "")
    .replace(/\s+(Low|Medium|High|XHigh|Extra\s*High|Max)\s*$/i, "")
    .trim();
}

export function isOrchestratorModelLabelOrId(labelOrId) {
  return /^orchestrator\b|orchestrator[-_]|^model_placeholder_m(537|667|668)$/i.test(String(labelOrId || "").trim());
}

export function isModelEntryRestrictedOrSunset(m) {
  if (!m || typeof m !== "object") return false;
  const tag = String(m.tagTitle || m.tag || "").trim();
  return Boolean(m.disabled || m.isUnavailable || m.unavailable || /^(unavailable|upgrade|disabled)$/i.test(tag));
}

function isTrustedValidationUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return u.protocol === "https:" && TRUSTED_VALIDATION_DOMAINS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function parseCloudCodeApiError(resp, endpoint = "") {
  if (!resp) return null;
  const status = Number(resp.status || 0);
  let parsedData = resp.data || null;
  if (!parsedData && typeof resp.raw === "string" && resp.raw.trim()) {
    try {
      const rawParsed = JSON.parse(resp.raw);
      parsedData = Array.isArray(rawParsed) ? rawParsed[0] : rawParsed;
    } catch {}
  }
  const dataObj = Array.isArray(parsedData)
    ? (parsedData[0] && typeof parsedData[0] === "object" ? parsedData[0] : {})
    : (parsedData && typeof parsedData === "object" ? parsedData : {});
  if (status >= 200 && status < 300 && !dataObj?.error && !Array.isArray(dataObj?.ineligibleTiers)) {
    return null;
  }
  const errObj = dataObj?.error && typeof dataObj.error === "object" ? dataObj.error : {};
  const details = Array.isArray(errObj.details) ? errObj.details : [];
  let reason = "";
  let validationUrl = "";
  let validationFromStruct = false;
  let detailMessage = "";

  for (const d of details) {
    if (!d || typeof d !== "object") continue;
    if (!reason && d.reason) reason = String(d.reason).trim();
    const meta = d.metadata && typeof d.metadata === "object" ? d.metadata : null;
    if (meta) {
      if (!validationUrl) {
        const candUrl = String(meta.validation_url || meta.validationUrl || meta.appeal_url || meta.url || "").trim();
        if (isTrustedValidationUrl(candUrl)) {
          validationUrl = candUrl;
          validationFromStruct = true;
        }
      }
      if (!detailMessage) {
        const metaMsg = String(meta.validation_error_message || meta.message || "").trim();
        if (metaMsg) detailMessage = metaMsg;
      }
    }
    if (Array.isArray(d.links)) {
      for (const l of d.links) {
        if (!validationUrl && l?.url && isTrustedValidationUrl(l.url)) {
          validationUrl = String(l.url).trim();
          validationFromStruct = true;
        }
      }
    }
  }
  for (const t of dataObj?.ineligibleTiers || []) {
    const vUrl = String(t?.validationUrl || "").trim();
    if (!validationUrl && isTrustedValidationUrl(vUrl)) {
      validationUrl = vUrl;
      validationFromStruct = true;
    }
    if (!reason && t?.reasonCode) reason = String(t.reasonCode).trim();
    if (!detailMessage && t?.reasonMessage) detailMessage = String(t.reasonMessage).trim();
  }

  const rawBodyMsg = String(
    errObj.message || dataObj?.error_description || dataObj?.message || resp.error || resp.raw || ""
  ).trim();
  if (!validationUrl) {
    const m = /https:\/\/[^\s"'<>]+/i.exec(`${detailMessage} ${rawBodyMsg}`);
    if (m && isTrustedValidationUrl(m[0].replace(/[.,;)]+$/, ""))) {
      validationUrl = m[0].replace(/[.,;)]+$/, "");
    }
  }
  if (!reason && /#3501|valid license/i.test(rawBodyMsg)) reason = "#3501";

  const combined = `${reason} ${errObj.status || ""} ${rawBodyMsg} ${detailMessage}`.trim();
  let category = "upstream_error";
  if (status === 401 || /invalid_grant|UNAUTHENTICATED|invalid authentication/i.test(combined)) {
    category = "auth_expired";
    if (!validationFromStruct) validationUrl = "";
  } else if (/#3501|valid license/i.test(combined)) {
    category = "license_3501";
  } else if (/RESTRICTED_AGE|verified your age|18 years old or older/i.test(combined)) {
    category = "age_verification_required";
    if (!reason) reason = "RESTRICTED_AGE";
    if (!validationUrl) validationUrl = "https://myaccount.google.com/age-verification";
  } else if (/VALIDATION_REQUIRED|verify your account|validation_url/i.test(combined) || Boolean(validationUrl)) {
    category = "validation_required";
    if (!reason) reason = "VALIDATION_REQUIRED";
  } else if (status === 429 || /RESOURCE_EXHAUSTED|rate limit|quota/i.test(combined)) {
    category = "quota_exhausted";
  } else if (status === 403 || /PERMISSION_DENIED|not eligible|country|region|unsupported/i.test(combined)) {
    category = "region_or_eligibility";
  } else if (status < 0) {
    category = "network_error";
  }

  const message = rawBodyMsg
    ? (status > 0 && !new RegExp(`^HTTP\\s+${status}\\b`, "i").test(rawBodyMsg)
        ? `HTTP ${status}: ${rawBodyMsg}`
        : rawBodyMsg).slice(0, 500)
    : (status > 0 ? `HTTP ${status}` : "");

  return {
    status,
    apiStatus: String(errObj.status || ""),
    reason,
    category,
    endpoint,
    message,
    validationUrl
  };
}

export function decodeBody(buf, encoding) {
  const enc = String(encoding || "").toLowerCase();
  if (!buf.length) return "";
  try {
    if (enc.includes("gzip")) return zlib.gunzipSync(buf).toString("utf8");
    if (enc.includes("deflate")) return zlib.inflateSync(buf).toString("utf8");
    if (enc.includes("br")) return zlib.brotliDecompressSync(buf).toString("utf8");
  } catch {}
  return buf.toString("utf8");
}

export async function callCloudCodeApi(config, endpointPath, accessToken, payloadObj = {}, hostname = "") {
  const host = hostname || config.upstreamHost;
  const body = JSON.stringify(payloadObj || {});
  const execOnce = () =>
    new Promise((resolve) => {
      let done = false;
      const finish = (v) => {
        if (!done) {
          done = true;
          resolve(v);
        }
      };
      const req = https.request(
        {
          hostname: host,
          port: 443,
          path: endpointPath,
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
            "Accept-Encoding": "gzip, deflate, br",
            "User-Agent": `antigravity/cli/${config.clientVersion} (aidev_client; os_type=linux; arch=amd64; auth_method=consumer)`,
            "Content-Length": Buffer.byteLength(body)
          },
          timeout: 12000
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const raw = decodeBody(Buffer.concat(chunks), res.headers["content-encoding"]);
            let data = null;
            try {
              data = JSON.parse(raw);
            } catch {}
            finish({ status: res.statusCode || 0, data, raw });
          });
        }
      );
      req.on("error", (err) => finish({ status: -1, data: null, error: err.message }));
      req.on("timeout", () => {
        req.destroy();
        finish({ status: -2, data: null, error: "timeout" });
      });
      req.write(body);
      req.end();
    });

  const first = await execOnce();
  if (first.status !== -1 && first.status !== -2) return first;
  await new Promise((r) => setTimeout(r, 450));
  return execOnce();
}

export function detectAccountTier(modelsObj, userTierStr = "", prevTierCode = "") {
  const combined = String(userTierStr || "").trim();
  let tierCode = "Unknown";
  let tierName = "Unknown";
  if (/ultra|g1-ultra/i.test(combined)) {
    tierCode = "Ultra";
    tierName = "Google AI Ultra";
  } else if (/\bpro\b|g1-pro/i.test(combined)) {
    tierCode = "Pro";
    tierName = "Google AI Pro";
  } else if (/\bplus\b|g1-plus/i.test(combined)) {
    tierCode = "Plus";
    tierName = "Google AI Plus";
  } else if (/\bfree\b|standard-tier|free-tier|legacy-tier|basic-tier|starter/i.test(combined)) {
    tierCode = "Free";
    tierName = "Google AI Free";
  } else if (/^(Ultra|Pro|Plus|Free)$/i.test(prevTierCode)) {
    tierCode = prevTierCode.charAt(0).toUpperCase() + prevTierCode.slice(1).toLowerCase();
    tierName = `Google AI ${tierCode}`;
  }

  let paidProRestricted = false;
  if (tierCode === "Pro" && modelsObj && typeof modelsObj === "object") {
    for (const [k, m] of Object.entries(modelsObj)) {
      if (!m || typeof m !== "object") continue;
      if (isModelEntryRestrictedOrSunset(m) || /disabled$/i.test(k)) {
        const desc = String(m.tagDescription || m.description || m.unavailableReason || "");
        if (/paid\s+pro|non[-\s]?trial\s+pro/i.test(desc)) {
          paidProRestricted = true;
          break;
        }
      }
    }
  }
  const hasArgonAccess =
    tierCode === "Ultra" ||
    (tierCode === "Pro" && modelsObj && !Object.prototype.hasOwnProperty.call(modelsObj, "gemini-4-argon-disabled"));

  return {
    tierCode,
    tierName,
    tierSubCode: tierCode === "Pro" ? (paidProRestricted ? "pro_lite" : "pro") : "",
    paidProRestricted,
    hasArgonAccess
  };
}

export function syncPoolSubTiers(state) {
  const proEntries = [];
  for (const acc of Object.values(state.accounts || {})) {
    if (acc?.tierCode !== "Pro") continue;
    const set = new Set();
    for (const m of acc.cachedQuota?.availableModels || []) {
      const lbl = stripModelVariantSuffix(m.label || m.modelId || "").toLowerCase();
      if (lbl) set.add(lbl);
    }
    proEntries.push({ acc, set, explicit: Boolean(acc.paidProRestricted) });
  }
  let refSize = 0;
  let refSet = new Set();
  for (const p of proEntries) {
    if (!p.explicit && p.set.size > refSize) {
      refSize = p.set.size;
      refSet = p.set;
    }
  }
  for (const { acc, set, explicit } of proEntries) {
    let isLite = explicit;
    if (!isLite && refSet.size >= 4 && set.size > 0) {
      let hit = 0;
      for (const k of refSet) if (set.has(k)) hit += 1;
      if (hit / refSet.size < 0.75 && refSet.size - hit >= 2) isLite = true;
    }
    acc.tierSubCode = isLite ? "pro_lite" : "pro";
    acc.paidProRestricted = isLite;
    if (acc.cachedQuota) acc.cachedQuota.tierSubCode = acc.tierSubCode;
  }
}

export function learnModelsIntoRegistry(state, rawModelsResp) {
  const models = rawModelsResp?.models;
  if (!models || typeof models !== "object") return;
  const reg = state.meta.dynamicModelRegistry;
  for (const [slug, m] of Object.entries(models)) {
    if (!m || typeof m !== "object" || /disabled$/i.test(slug) || isModelEntryRestrictedOrSunset(m)) continue;
    const rawDisp = String(m.displayName || m.label || "").trim();
    if (!rawDisp || isLegacyDeprecatedModel(rawDisp) || isLegacyDeprecatedModel(slug)) continue;
    if (isOrchestratorModelLabelOrId(rawDisp) || isOrchestratorModelLabelOrId(slug)) continue;
    const fam = stripModelVariantSuffix(rawDisp);
    if (!fam) continue;
    if (!/^model_(placeholder|openai)_/i.test(slug)) {
      reg.labelToSlug[fam.toLowerCase()] = slug;
    } else {
      reg.placeholderToFamily[slug.toLowerCase()] = fam;
    }
  }
}

export async function ensureValidAccessToken(config, store, acc) {
  const tokObj = acc?.storedToken;
  if (!tokObj?.token) return "";
  let accessToken = tokObj.token.access_token || "";
  const refreshToken = tokObj.token.refresh_token || "";
  const expMs = tokObj.token.expiry ? new Date(tokObj.token.expiry).getTime() : 0;
  const now = Date.now();
  const expired = !accessToken || (expMs > 0 && expMs <= now + 15000);
  const expiringSoon = !accessToken || tokObj.token.refreshedForRt !== refreshToken || (expMs > 0 && expMs - now < 300000);

  if (expiringSoon && refreshToken) {
    try {
      const refreshed = await refreshOAuthAccessToken(config, refreshToken);
      if (refreshed?.access_token) {
        accessToken = refreshed.access_token;
        tokObj.token.access_token = accessToken;
        tokObj.token.refreshedForRt = refreshToken;
        tokObj.token.expiry = new Date(Date.now() + (Number(refreshed.expires_in) || 3599) * 1000).toISOString();
        acc.authExpired = false;
        delete acc.lastTokenRefreshError;
        store.save();
      }
    } catch (err) {
      acc.lastTokenRefreshError = { at: Date.now(), message: String(err?.message || err).slice(0, 260) };
      if (err?.isAuthExpired) {
        acc.authExpired = true;
        store.save();
        return "";
      }
      if (expired) {
        store.save();
        return "";
      }
    }
  }
  return expired && !accessToken ? "" : accessToken;
}

export function parseQuotaExhaustedResetMs(text) {
  const s = String(text || "");
  if (!s) return null;
  const now = Date.now();
  const resMatch = /Resets in\s+((?:\d+\s*[dhms]\s*)+)/i.exec(s);
  if (resMatch) {
    let totalSec = 0;
    for (const part of resMatch[1].matchAll(/(\d+)\s*([dhms])/gi)) {
      const val = Number(part[1] || 0);
      const unit = String(part[2] || "").toLowerCase();
      if (unit === "d") totalSec += val * 86400;
      else if (unit === "h") totalSec += val * 3600;
      else if (unit === "m") totalSec += val * 60;
      else if (unit === "s") totalSec += val;
    }
    if (totalSec > 0) {
      const durationMs = totalSec * 1000;
      const resetAtMs = now + durationMs;
      return { durationMs, resetAtMs, resetTime: new Date(resetAtMs).toISOString() };
    }
  }
  const delayMatch = /quotaResetDelay["':\s]+(\d+)s/i.exec(s);
  if (delayMatch) {
    const sec = Number(delayMatch[1] || 0);
    if (sec > 0) {
      const durationMs = sec * 1000;
      const resetAtMs = now + durationMs;
      return { durationMs, resetAtMs, resetTime: new Date(resetAtMs).toISOString() };
    }
  }
  const tsMatch = /quotaResetTimeStamp["':\s]+([0-9T:\-.+Z]+)/i.exec(s);
  if (tsMatch) {
    const parsedMs = new Date(tsMatch[1]).getTime();
    if (Number.isFinite(parsedMs) && parsedMs > now) {
      return { durationMs: parsedMs - now, resetAtMs: parsedMs, resetTime: new Date(parsedMs).toISOString() };
    }
  }
  return null;
}

export function getActiveQuotaExhaustedEntry(acc, baseFamily, matchedModel = null) {
  const map = acc?.quotaExhaustedByModel;
  if (!map || typeof map !== "object") return null;
  const nowMs = Date.now();
  const candidates = [];
  const pushKey = (k) => {
    const clean = String(k || "").trim().toLowerCase();
    if (clean && !candidates.includes(clean)) candidates.push(clean);
  };
  pushKey(baseFamily);
  pushKey(matchedModel?.modelId);
  pushKey(matchedModel?.label);
  for (const [k, entry] of Object.entries(map)) {
    if (!entry || Number(entry.until || 0) <= nowMs) {
      delete map[k];
      continue;
    }
    if (candidates.includes(k.toLowerCase())) {
      return entry;
    }
  }
  if (Object.keys(map).length === 0) delete acc.quotaExhaustedByModel;
  return null;
}

export function applyQuotaExhaustedOverridesToQuota(acc, quotaObj) {
  const map = acc?.quotaExhaustedByModel;
  if (!map || typeof map !== "object") return false;
  const nowMs = Date.now();
  const activeEntries = [];
  for (const [k, entry] of Object.entries(map)) {
    if (!entry || Number(entry.until || 0) <= nowMs) {
      delete map[k];
    } else {
      activeEntries.push([k.toLowerCase(), entry]);
    }
  }
  if (activeEntries.length === 0) {
    delete acc.quotaExhaustedByModel;
    return false;
  }
  const models = Array.isArray(quotaObj?.availableModels) ? quotaObj.availableModels : [];
  let changed = false;
  for (const m of models) {
    if (!m || typeof m !== "object") continue;
    const mId = String(m.modelId || m.label || "").trim().toLowerCase();
    const mVars = Array.isArray(m.variantIds) ? m.variantIds.map((v) => String(v).trim().toLowerCase()) : [];
    const hit = activeEntries.find(([k]) => k === mId || mVars.includes(k));
    if (!hit) continue;
    const entry = hit[1];
    if (Number(m.remainingPct ?? 0) > 0 || Number(m.weeklyPct ?? 0) > 0 || Number(m.fiveHourPct ?? 0) > 0 || !m.exhaustedByProxy429) {
      m.remainingPct = 0;
      m.weeklyPct = 0;
      m.fiveHourPct = 0;
      if (entry.resetTime) {
        m.resetTime = entry.resetTime;
        m.weeklyResetTime = entry.resetTime;
        m.fiveHourResetTime = entry.resetTime;
      }
      m.exhaustedByProxy429 = true;
      changed = true;
    }
  }
  return changed;
}

export function probeAccountQuota(config, store, accountId) {
  if (inFlightProbes.has(accountId)) return inFlightProbes.get(accountId);

  const p = (async () => {
    const state = store.getState();
    const acc = state.accounts[accountId];
    if (!acc) return null;

    const token = await ensureValidAccessToken(config, store, acc);
    if (!token) return acc.cachedQuota || null;

    const metadata = { ideType: "JETSKI", ideVersion: config.clientVersion, pluginType: "GEMINI", platform: "LINUX_AMD64" };
    let loadResp = await callCloudCodeApi(config, "/v1internal:loadCodeAssist", token, { metadata }, config.fallbackHost);
    if (loadResp.status !== 200 || !loadResp.data) {
      const alt = await callCloudCodeApi(config, "/v1internal:loadCodeAssist", token, { metadata }, config.upstreamHost);
      if (alt.status === 200 && alt.data) loadResp = alt;
    }

    let userTier = "";
    let ineligibleInfo = null;
    if (loadResp.status === 200 && loadResp.data) {
      const pid = String(loadResp.data.cloudaicompanionProject?.id || loadResp.data.cloudaicompanionProject || "").trim();
      if (pid && !/consumer/i.test(pid)) acc.companionProjectId = pid;
      const pTier = loadResp.data.paidTier?.id || loadResp.data.paidTier?.name ? loadResp.data.paidTier : (loadResp.data.currentTier || {});
      userTier = `${pTier.id || ""} ${pTier.name || ""}`.trim() || "free-tier";
      if (Array.isArray(loadResp.data.ineligibleTiers) && loadResp.data.ineligibleTiers.length > 0) {
        ineligibleInfo = parseCloudCodeApiError({ status: 403, data: loadResp.data }, "loadCodeAssist");
      }
    }

    const reqPayload = acc.companionProjectId ? { project: acc.companionProjectId } : {};
    let [modelsResp, quotaResp] = await Promise.all([
      callCloudCodeApi(config, "/v1internal:fetchAvailableModels", token, reqPayload, config.upstreamHost),
      callCloudCodeApi(config, "/v1internal:retrieveUserQuotaSummary", token, reqPayload, config.upstreamHost)
    ]);

    if (modelsResp.status !== 200 && acc.companionProjectId) {
      const fb = await callCloudCodeApi(config, "/v1internal:fetchAvailableModels", token, {}, config.upstreamHost);
      if (fb.status === 200) modelsResp = fb;
    }

    if (modelsResp.status === 200 && modelsResp.data?.models) {
      learnModelsIntoRegistry(state, modelsResp.data);
      const prevTierCode = acc.tierCode || "";
      const tierInfo = detectAccountTier(modelsResp.data.models, userTier, prevTierCode);
      if (tierInfo.tierCode !== "Unknown" && prevTierCode && prevTierCode !== "Unknown" && prevTierCode !== tierInfo.tierCode) {
        delete acc.quotaExhaustedByModel;
      }
      const quotaGroups = [];
      for (const g of quotaResp.data?.groups || []) {
        const gName = String(g.displayName || g.groupId || "").trim();
        if (!gName || (!tierInfo.hasArgonAccess && /argon/i.test(gName))) continue;
        const buckets = (g.buckets || []).map((b) => ({
          bucketId: b.bucketId || "",
          window: b.window || "",
          remainingPct: b.remainingFraction !== undefined ? Math.round(Number(b.remainingFraction) * 100) : (b.resetTime ? 0 : 100),
          resetTime: b.resetTime || ""
        }));
        if (buckets.length > 0) {
          quotaGroups.push({ id: g.groupId || gName, displayName: gName, description: g.description || "", buckets });
        }
      }

      const grouped = new Map();
      const allowed = new Set();
      for (const s of modelsResp.data.agentModelSorts || []) {
        for (const grp of s?.groups || []) {
          for (const mid of grp?.modelIds || []) if (mid) allowed.add(String(mid));
        }
      }
      const entries = allowed.size > 0
        ? Array.from(allowed).filter((id) => modelsResp.data.models[id]).map((id) => [id, modelsResp.data.models[id]])
        : Object.entries(modelsResp.data.models);

      for (const [mid, m] of entries) {
        if (!m || /disabled$/i.test(mid) || isModelEntryRestrictedOrSunset(m)) continue;
        const rawDisp = String(m.displayName || m.label || mid).trim();
        const baseLabel = stripModelVariantSuffix(rawDisp);
        if (!baseLabel || isLegacyDeprecatedModel(baseLabel) || isOrchestratorModelLabelOrId(baseLabel)) continue;
        const pct = m.quotaInfo?.remainingFraction !== undefined
          ? Math.round(Number(m.quotaInfo.remainingFraction) * 100)
          : (m.quotaInfo?.resetTime ? 0 : 100);
        const rst = m.quotaInfo?.resetTime || "";
        if (!grouped.has(baseLabel)) {
          grouped.set(baseLabel, { label: baseLabel, modelId: baseLabel, variantIds: [baseLabel, rawDisp, mid], remainingPct: pct, resetTime: rst });
        } else {
          const item = grouped.get(baseLabel);
          if (!item.variantIds.includes(rawDisp)) item.variantIds.push(rawDisp);
          if (!item.variantIds.includes(mid)) item.variantIds.push(mid);
        }
      }

      acc.tierCode = tierInfo.tierCode;
      acc.tierName = tierInfo.tierName;
      acc.tierSubCode = tierInfo.tierSubCode;
      acc.paidProRestricted = tierInfo.paidProRestricted;
      acc.hasArgonAccess = tierInfo.hasArgonAccess;
      acc.cachedQuota = {
        tierCode: tierInfo.tierCode,
        tierName: tierInfo.tierName,
        tierSubCode: tierInfo.tierSubCode,
        hasArgonAccess: tierInfo.hasArgonAccess,
        quotaGroups,
        availableModels: Array.from(grouped.values()),
        updatedAt: Date.now()
      };
      applyQuotaExhaustedOverridesToQuota(acc, acc.cachedQuota);
      acc.lastProbeError = ineligibleInfo ? { ...ineligibleInfo, at: Date.now() } : null;
      delete acc.routeBlockedUntil;
      syncPoolSubTiers(state);
      store.save();
      return acc.cachedQuota;
    }

    const errInfo = parseCloudCodeApiError(modelsResp, "fetchAvailableModels") || ineligibleInfo;
    if (errInfo) {
      acc.lastProbeError = { ...errInfo, at: Date.now() };
      delete acc.routeBlockedUntil;
      store.save();
    }
    return acc.cachedQuota || null;
  })().finally(() => {
    inFlightProbes.delete(accountId);
  });

  inFlightProbes.set(accountId, p);
  return p;
}
