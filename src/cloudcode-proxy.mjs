import http from "node:http";
import https from "node:https";
import zlib from "node:zlib";
import {
  applyQuotaExhaustedOverridesToQuota,
  decodeBody,
  ensureValidAccessToken,
  parseCloudCodeApiError,
  parseQuotaExhaustedResetMs,
  probeAccountQuota
} from "./quota-probe.mjs";
import { patchFetchAvailableModelsWithPool, selectAccountForModel, stripThoughtSignaturesFromJson } from "./router.mjs";

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function forwardHttpsRequest({ hostname, path, method, headers, bodyBuf, timeoutMs, signal }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (!settled) {
        settled = true;
        resolve(val);
      }
    };
    const req = https.request({ hostname, port: 443, path, method, headers, timeout: timeoutMs }, (res) => finish({ ok: true, res }));
    if (signal) {
      const onAbort = () => req.destroy(new Error("client aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
      req.on("close", () => signal.removeEventListener("abort", onAbort));
    }
    req.on("error", (err) => finish({ ok: false, error: err }));
    req.on("timeout", () => {
      req.destroy(new Error("upstream timeout"));
      finish({ ok: false, error: new Error("upstream timeout") });
    });
    if (bodyBuf?.length) req.write(bodyBuf);
    req.end();
  });
}

function cleanForwardHeaders(inHeaders, targetHost, bodyLen, bearerToken = "") {
  const out = {};
  for (const [k, v] of Object.entries(inHeaders || {})) {
    const kl = k.toLowerCase();
    if (["host", "content-length", "connection", "transfer-encoding"].includes(kl)) continue;
    out[k] = v;
  }
  out.host = targetHost;
  out["content-length"] = String(bodyLen);
  if (bearerToken) out.authorization = `Bearer ${bearerToken}`;
  return out;
}

function sendErrorResponse(res, status, message) {
  if (res.headersSent) return;
  const buf = Buffer.from(JSON.stringify({ error: { code: status, message } }), "utf8");
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": buf.length });
  res.end(buf);
}

/**
 * Transparent CloudCode proxy & model router on PROXY_PORT (default 8091).
 */
export function startProxyServer(config, store) {
  const stats = { requests: 0, routed: 0, passthrough: 0, retries: 0, lastRoutedAt: 0 };
  const probeTimers = new Map();

  const scheduleQuotaRefresh = (accountId) => {
    if (!accountId) return;
    if (probeTimers.has(accountId)) clearTimeout(probeTimers.get(accountId));
    probeTimers.set(
      accountId,
      setTimeout(() => {
        probeTimers.delete(accountId);
        probeAccountQuota(config, store, accountId).catch(() => {});
      }, 12000)
    );
  };

  const server = http.createServer(async (req, res) => {
    if (req.url === "/__agy_proxy_ping") {
      const body = Buffer.from(JSON.stringify({ ok: true, service: "antigravity-relay-server", pid: process.pid, stats }), "utf8");
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": body.length });
      res.end(body);
      return;
    }

    stats.requests += 1;
    const ac = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) ac.abort();
    });

    const rawBody = await readRequestBody(req).catch(() => Buffer.alloc(0));
    const state = store.getState();
    const poolAccounts = Object.values(state.accounts || {}).filter((a) => a && a.storedToken?.token);

    // 0-account safety fallback: pure transparent passthrough
    if (poolAccounts.length === 0) {
      stats.passthrough += 1;
      const fwd = await forwardHttpsRequest({
        hostname: config.upstreamHost,
        path: req.url,
        method: req.method,
        headers: cleanForwardHeaders(req.headers, config.upstreamHost, rawBody.length),
        bodyBuf: rawBody,
        timeoutMs: config.requestTimeoutMs,
        signal: ac.signal
      });
      if (!fwd.ok) return sendErrorResponse(res, 502, fwd.error?.message || "Upstream passthrough error");
      const rHeaders = { ...fwd.res.headers };
      delete rHeaders["transfer-encoding"];
      res.writeHead(fwd.res.statusCode || 200, rHeaders);
      fwd.res.pipe(res);
      return;
    }

    let parsedJson = null;
    try {
      if (rawBody.length > 0) parsedJson = JSON.parse(rawBody.toString("utf8"));
    } catch {}

    const urlLower = String(req.url || "").toLowerCase();
    const isInference = Boolean(parsedJson && (parsedJson.model || /generatecontent|counttokens/i.test(urlLower)));
    const isModelsList = /fetchavailablemodels/i.test(urlLower);
    const autoRetry = state.routing?.autoRetryOnTransientError !== false;
    const excludedIds = new Set();

    const maxAttempts = isInference ? Math.max(poolAccounts.length + 2, 4) : 2;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (ac.signal.aborted) return;

      const rawModel = String(parsedJson?.model || "");
      const picked = selectAccountForModel(rawModel, state, excludedIds);
      const targetAcc = picked?.acc || null;
      const token = targetAcc ? await ensureValidAccessToken(config, store, targetAcc) : "";

      let bodyToSend = rawBody;
      if (parsedJson && token) {
        const cloned = JSON.parse(JSON.stringify(parsedJson));
        stripThoughtSignaturesFromJson(cloned);
        if (targetAcc?.companionProjectId && "project" in cloned) {
          cloned.project = targetAcc.companionProjectId;
        }
        bodyToSend = Buffer.from(JSON.stringify(cloned), "utf8");
      }

      const targetHost = config.upstreamHost;
      const headers = cleanForwardHeaders(req.headers, targetHost, bodyToSend.length, token);
      if (!token) {
        stats.passthrough += 1;
      } else {
        stats.routed += 1;
        stats.lastRoutedAt = Date.now();
      }

      const fwd = await forwardHttpsRequest({
        hostname: targetHost,
        path: req.url,
        method: req.method,
        headers,
        bodyBuf: bodyToSend,
        timeoutMs: config.requestTimeoutMs,
        signal: ac.signal
      });

      if (!fwd.ok) {
        if (autoRetry && attempt + 1 < maxAttempts) {
          stats.retries += 1;
          await sleep(Math.min(3000, 800 * (attempt + 1)), ac.signal);
          continue;
        }
        return sendErrorResponse(res, 502, fwd.error?.message || "Upstream connection failed");
      }

      const status = fwd.res.statusCode || 200;
      if (status >= 200 && status < 300) {
        if (targetAcc && isInference) {
          if (targetAcc.lastProbeError || targetAcc.routeBlockedUntil || targetAcc.lastTokenRefreshError) {
            delete targetAcc.lastProbeError;
            delete targetAcc.routeBlockedUntil;
            delete targetAcc.lastTokenRefreshError;
            store.save();
          }
          scheduleQuotaRefresh(targetAcc.id);
        }
        if (isModelsList) {
          const chunks = [];
          fwd.res.on("data", (c) => chunks.push(c));
          fwd.res.on("end", () => {
            let rawResp = Buffer.concat(chunks);
            const enc = String(fwd.res.headers["content-encoding"] || "").toLowerCase();
            let decoded = rawResp;
            try {
              if (enc.includes("gzip")) decoded = zlib.gunzipSync(rawResp);
              else if (enc.includes("deflate")) decoded = zlib.inflateSync(rawResp);
              else if (enc.includes("br")) decoded = zlib.brotliDecompressSync(rawResp);
            } catch {}
            const patched = patchFetchAvailableModelsWithPool(decoded, store.getState());
            const outHdr = { ...fwd.res.headers };
            delete outHdr["content-encoding"];
            delete outHdr["transfer-encoding"];
            outHdr["content-length"] = String(patched.length);
            res.writeHead(status, outHdr);
            res.end(patched);
          });
          return;
        }
        const outHdr = { ...fwd.res.headers };
        delete outHdr["transfer-encoding"];
        res.writeHead(status, outHdr);
        fwd.res.pipe(res);
        return;
      }

      const errChunks = [];
      for await (const ch of fwd.res) errChunks.push(ch);
      const errBuf = Buffer.concat(errChunks);
      const errText = decodeBody(errBuf, fwd.res.headers["content-encoding"]);
      const isHelperNotFoundRetry = Boolean(picked?.isInternalHelper && status === 404);

      if (targetAcc && (status === 401 || status === 403 || status === 429 || isHelperNotFoundRetry)) {
        excludedIds.add(targetAcc.id);
        if (status === 401 || status === 403) {
          const parsedErr = parseCloudCodeApiError({ status, raw: errText }, req.url);
          if (parsedErr) {
            targetAcc.lastProbeError = { ...parsedErr, at: Date.now() };
            delete targetAcc.routeBlockedUntil;
            store.save();
          }
        } else if (status === 429) {
          const parsedErr = parseCloudCodeApiError({ status: 429, raw: errText }, req.url);
          const errCombined = `${parsedErr?.reason || ""} ${parsedErr?.message || ""} ${errText}`;
          if (/QUOTA_EXHAUSTED|Individual quota reached|quota reached|Resets in/i.test(errCombined)) {
            const resetInfo = parseQuotaExhaustedResetMs(errCombined);
            const untilMs = resetInfo ? resetInfo.resetAtMs : (Date.now() + 600000);
            const resetTime = resetInfo ? resetInfo.resetTime : new Date(untilMs).toISOString();
            const familyKey = String(picked?.family || rawModel || "").trim().toLowerCase();
            if (familyKey) {
              if (!targetAcc.quotaExhaustedByModel || typeof targetAcc.quotaExhaustedByModel !== "object") {
                targetAcc.quotaExhaustedByModel = {};
              }
              targetAcc.quotaExhaustedByModel[familyKey] = {
                until: untilMs,
                resetTime,
                at: Date.now(),
                reason: parsedErr?.reason || "QUOTA_EXHAUSTED",
                message: String(parsedErr?.message || "").slice(0, 300)
              };
              applyQuotaExhaustedOverridesToQuota(targetAcc, targetAcc.cachedQuota);
              store.save();
            }
          }
        }
      }

      const canRetry =
        attempt + 1 < maxAttempts &&
        (status === 429 || status === 401 || status === 403 || isHelperNotFoundRetry || (autoRetry && [500, 502, 503, 504].includes(status)));
      if (canRetry) {
        stats.retries += 1;
        if (excludedIds.size >= poolAccounts.length) {
          if (!autoRetry) break;
          excludedIds.clear();
          const retryAfter = Number.parseInt(String(fwd.res.headers["retry-after"] || "2"), 10);
          await sleep(Math.min(6000, Math.max(800, (Number.isFinite(retryAfter) ? retryAfter : 2) * 1000)), ac.signal);
        }
        continue;
      }

      const outHdr = { ...fwd.res.headers };
      delete outHdr["transfer-encoding"];
      outHdr["content-length"] = String(errBuf.length);
      res.writeHead(status, outHdr);
      res.end(errBuf);
      return;
    }

    sendErrorResponse(res, 429, "All pooled accounts temporarily unavailable or rate-limited.");
  });

  server.listen(config.proxyPort, config.proxyHost, () => {
    console.log(`[proxy] CloudCode router listening on http://${config.proxyHost}:${config.proxyPort}`);
  });

  return { server, getStats: () => ({ ...stats, ping: true }) };
}
