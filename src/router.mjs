import { stripModelVariantSuffix } from "./quota-probe.mjs";

const WEEK_PENALTY_MS = 7 * 24 * 3600 * 1000;
const FALLBACK_TIER_ORDER = ["free", "plus", "pro_lite", "pro", "ultra"];

export function stripThoughtSignaturesFromJson(node) {
  if (!node || typeof node !== "object") return 0;
  let count = 0;
  if (Array.isArray(node)) {
    for (const item of node) count += stripThoughtSignaturesFromJson(item);
    return count;
  }
  let strippedHere = false;
  for (const key of Object.keys(node)) {
    if (key === "thoughtSignature" || key === "thought_signature") {
      delete node[key];
      strippedHere = true;
      count += 1;
    } else if (node[key] && typeof node[key] === "object") {
      const sub = stripThoughtSignaturesFromJson(node[key]);
      count += sub;
      if (sub > 0 && key === "parts" && Array.isArray(node.parts)) {
        const filtered = node.parts.filter((p) => {
          if (!p || typeof p !== "object" || Array.isArray(p)) return true;
          const ks = Object.keys(p);
          return !(ks.length === 0 || (ks.length === 1 && ks[0] === "thought" && p.thought === true));
        });
        node.parts = filtered.length > 0 ? filtered : [{ text: "..." }];
      }
    }
  }
  if (strippedHere && (!node.text || String(node.text).trim() === "")) {
    const rest = Object.keys(node).filter((k) => k !== "thought");
    if (rest.length === 0) delete node.thought;
  }
  return count;
}

export function getAccountTierKey(acc) {
  const code = String(acc?.tierCode || acc?.cachedQuota?.tierCode || "").toLowerCase();
  if (code === "ultra") return "ultra";
  if (code === "pro") {
    return acc?.tierSubCode === "pro_lite" || acc?.paidProRestricted ? "pro_lite" : "pro";
  }
  if (code === "plus") return "plus";
  if (code === "free") return "free";
  return "";
}

export function isAccountRouteBlocked(acc, now = Date.now()) {
  if (!acc || acc.authExpired) return true;
  if (Number(acc.routeBlockedUntil || 0) > now) return true;
  const err = acc.lastProbeError;
  if (!err || typeof err !== "object") return false;
  if (err.status === 401 || err.status === 403) return true;
  return ["auth_expired", "license_3501", "validation_required", "region_or_eligibility"].includes(err.category);
}

export function resolveModelFamily(rawModel, state) {
  const s = String(rawModel || "").trim();
  if (!s) return "";
  const lower = s.toLowerCase();
  const stripped = stripModelVariantSuffix(s);
  const strippedLower = stripped.toLowerCase();
  const reg = state.meta?.dynamicModelRegistry || {};

  if (reg.placeholderToFamily?.[lower]) return reg.placeholderToFamily[lower];
  if (reg.placeholderToFamily?.[strippedLower]) return reg.placeholderToFamily[strippedLower];

  for (const acc of Object.values(state.accounts || {})) {
    for (const m of acc.cachedQuota?.availableModels || []) {
      const mFam = stripModelVariantSuffix(m.label || m.modelId || "");
      if (!mFam) continue;
      if (mFam.toLowerCase() === lower || mFam.toLowerCase() === strippedLower) return mFam;
      if (Array.isArray(m.variantIds) && m.variantIds.some((v) => String(v).toLowerCase() === lower)) {
        return mFam;
      }
    }
  }
  return stripped || s;
}

function findGroupForModel(groups, familyLower) {
  if (!Array.isArray(groups) || groups.length === 0) return null;
  for (const g of groups) {
    const d = `${g.displayName || ""} ${g.description || ""}`.toLowerCase();
    if (familyLower && d.includes(familyLower)) return g;
  }
  if (/claude|gpt/i.test(familyLower)) {
    return groups.find((g) => /claude|gpt/i.test(g.displayName || g.id || "")) || null;
  }
  if (/argon/i.test(familyLower)) {
    return groups.find((g) => /argon|gemini/i.test(g.displayName || g.id || "")) || null;
  }
  return groups.find((g) => /gemini/i.test(g.displayName || g.id || "")) || groups[0] || null;
}

export function extractModelDualQuota(quotaObj, matchedModel, familyStr) {
  const now = Date.now();
  const defWk = now + WEEK_PENALTY_MS;
  const grp = findGroupForModel(quotaObj?.quotaGroups || [], String(familyStr || "").toLowerCase());
  const bks = grp?.buckets || [];
  const bWk = bks.find((b) => /weekly|7d/i.test(b.window || b.bucketId || ""));
  const b5h = bks.find((b) => /5h/i.test(b.window || b.bucketId || ""));

  const weeklyPct = Number(bWk?.remainingPct ?? matchedModel?.remainingPct ?? 100);
  const wkStr = bWk?.resetTime || matchedModel?.resetTime || "";
  const wkMs = wkStr ? new Date(wkStr).getTime() : defWk;
  const weeklyResetMs = Number.isFinite(wkMs) && wkMs > 0 ? wkMs : defWk;

  const fiveHourPct = Number(b5h?.remainingPct ?? weeklyPct);
  const fhStr = b5h?.resetTime || wkStr;
  const fhMs = fhStr ? new Date(fhStr).getTime() : weeklyResetMs;
  const fiveHourResetMs = Number.isFinite(fhMs) && fhMs > 0 ? fhMs : weeklyResetMs;

  return { weeklyPct, weeklyResetMs, fiveHourPct, fiveHourResetMs };
}

function collectAccountCandidate(acc, familyLower, thresholdPct) {
  const quota = acc.cachedQuota;
  if (!quota || typeof quota !== "object") return null;
  const models = quota.availableModels || [];
  const matched = models.find((m) => {
    const id = String(m.modelId || m.label || "").toLowerCase();
    return id === familyLower || (Array.isArray(m.variantIds) && m.variantIds.some((v) => String(v).toLowerCase() === familyLower));
  });
  if (!matched && familyLower && models.length > 0 && !findGroupForModel(quota.quotaGroups, familyLower)) {
    return null;
  }
  const dual = extractModelDualQuota(quota, matched, familyLower);
  if (dual.weeklyPct <= 0 || dual.fiveHourPct <= 0) return null;

  const tierRank = FALLBACK_TIER_ORDER.indexOf(getAccountTierKey(acc));
  return {
    acc,
    matched,
    tierRank: tierRank >= 0 ? tierRank : FALLBACK_TIER_ORDER.length,
    weeklyPct: dual.weeklyPct,
    fiveHourPct: dual.fiveHourPct,
    fiveHourAboveThreshold: dual.fiveHourPct > thresholdPct,
    effectiveWeeklyResetMs: dual.weeklyResetMs + (dual.weeklyPct <= thresholdPct ? WEEK_PENALTY_MS : 0),
    fiveHourResetMs: dual.fiveHourResetMs
  };
}

function rankCandidates(candidates, preferLowerTier = false) {
  candidates.sort((a, b) => {
    if (preferLowerTier && a.tierRank !== b.tierRank) return a.tierRank - b.tierRank;
    if (a.fiveHourAboveThreshold !== b.fiveHourAboveThreshold) return a.fiveHourAboveThreshold ? -1 : 1;
    if (Math.abs(a.effectiveWeeklyResetMs - b.effectiveWeeklyResetMs) > 120000) {
      return a.effectiveWeeklyResetMs - b.effectiveWeeklyResetMs;
    }
    if (Math.abs(a.fiveHourResetMs - b.fiveHourResetMs) > 60000) {
      return a.fiveHourResetMs - b.fiveHourResetMs;
    }
    if (b.weeklyPct !== a.weeklyPct) return b.weeklyPct - a.weeklyPct;
    return b.fiveHourPct - a.fiveHourPct;
  });
  return candidates[0] || null;
}

export function selectAccountForModel(rawModel, state, excludedIds = new Set()) {
  const now = Date.now();
  const routing = state.routing || {};
  const thresholdPct = Number(routing.lowQuotaThresholdPct ?? 5);
  const allowFallback = routing.tierFallbackToAny !== false;
  const family = resolveModelFamily(rawModel, state);
  const familyLower = family.toLowerCase();
  const rawSpec = String(routing.models?.[family] || routing.models?.[rawModel] || routing.defaultPolicy || "auto_poll").trim();
  const routeSpec = rawSpec === "follow_current" ? "auto_poll" : rawSpec;

  const pool = Object.values(state.accounts || {}).filter(
    (acc) => acc && acc.storedToken?.token && !excludedIds.has(acc.id) && !isAccountRouteBlocked(acc, now)
  );
  if (pool.length === 0) return null;

  const tryPickBest = (list, preferLowerTier = false) => {
    const cands = list.map((acc) => collectAccountCandidate(acc, familyLower, thresholdPct)).filter(Boolean);
    return rankCandidates(cands, preferLowerTier);
  };

  if (routeSpec.startsWith("account:")) {
    const targetId = routeSpec.slice(8).trim();
    const pinned = pool.find((a) => a.id === targetId);
    if (pinned) {
      const hit = collectAccountCandidate(pinned, familyLower, thresholdPct);
      if (hit) return { acc: hit.acc, policy: routeSpec, family };
    }
    if (!allowFallback) return null;
    const pinnedTier = pinned ? getAccountTierKey(pinned) : "";
    if (pinnedTier) {
      const sameTier = tryPickBest(pool.filter((a) => getAccountTierKey(a) === pinnedTier));
      if (sameTier) return { acc: sameTier.acc, policy: routeSpec, family, fallback: true };
    }
  } else if (routeSpec.startsWith("tier:")) {
    const tierKey = routeSpec.slice(5).trim().toLowerCase();
    const matched = tryPickBest(pool.filter((a) => getAccountTierKey(a) === tierKey));
    if (matched) return { acc: matched.acc, policy: routeSpec, family };
    if (!allowFallback) return null;
    const fb = tryPickBest(pool, true);
    if (fb) return { acc: fb.acc, policy: routeSpec, family, fallback: true };
  }

  const best = tryPickBest(pool, false) || { acc: pool[0] };
  return best?.acc ? { acc: best.acc, policy: routeSpec, family } : null;
}

export function patchFetchAvailableModelsWithPool(rawBodyBuf, state) {
  try {
    const accounts = Object.values(state.accounts || {}).filter((a) => a && !isAccountRouteBlocked(a));
    if (accounts.length === 0) return rawBodyBuf;
    const payload = JSON.parse(rawBodyBuf.toString("utf8"));
    if (!payload?.models || typeof payload.models !== "object") return rawBodyBuf;
    let changed = false;
    for (const [slug, m] of Object.entries(payload.models)) {
      if (!m || typeof m !== "object" || /disabled$/i.test(slug)) continue;
      const fam = stripModelVariantSuffix(m.displayName || m.label || slug).toLowerCase();
      const cand = accounts.find((a) =>
        (a.cachedQuota?.availableModels || []).some((am) => {
          const id = String(am.modelId || am.label || "").toLowerCase();
          const hasVar = Array.isArray(am.variantIds) && am.variantIds.some((v) => String(v).toLowerCase() === slug.toLowerCase());
          return (id === fam || hasVar) && Number(am.remainingPct ?? 100) > 0;
        })
      );
      if (cand && (!m.quotaInfo || Number(m.quotaInfo.remainingFraction || 0) <= 0)) {
        m.quotaInfo = { ...(m.quotaInfo || {}), remainingFraction: 1 };
        changed = true;
      }
    }
    return changed ? Buffer.from(JSON.stringify(payload), "utf8") : rawBodyBuf;
  } catch {
    return rawBodyBuf;
  }
}
