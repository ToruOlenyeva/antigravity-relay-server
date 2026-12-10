import { getActiveQuotaExhaustedEntry, stripModelVariantSuffix } from "./quota-probe.mjs";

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
  const status = Number(err.status || 0);
  const cat = String(err.category || "").trim().toLowerCase();
  if (
    status === 401 ||
    status === 403 ||
    ["auth_expired", "license_3501", "age_verification_required", "validation_required", "region_or_eligibility", "region_restricted"].includes(cat)
  ) {
    return true;
  }
  const combined = `${err.reason || ""} ${err.apiStatus || ""} ${err.message || ""}`;
  return /#3501|valid license|RESTRICTED_AGE|VALIDATION_REQUIRED|verify your account|UNAUTHENTICATED|PERMISSION_DENIED|\b401\b|\b403\b/i.test(combined);
}

export function resolveModelFamily(rawModel, state) {
  const s = String(rawModel || "").trim();
  if (!s) return "";
  const lower = s.toLowerCase();
  const stripped = stripModelVariantSuffix(s);
  const strippedLower = stripped.toLowerCase();
  const strippedNorm = strippedLower.replace(/[-_\s]+/g, " ").trim();
  const reg = state.meta?.dynamicModelRegistry || {};

  if (reg.placeholderToFamily?.[lower]) return reg.placeholderToFamily[lower];
  if (reg.placeholderToFamily?.[strippedLower]) return reg.placeholderToFamily[strippedLower];

  for (const acc of Object.values(state.accounts || {})) {
    for (const m of acc.cachedQuota?.availableModels || []) {
      const mFam = stripModelVariantSuffix(m.label || m.modelId || "");
      if (!mFam) continue;
      const mFamLower = mFam.toLowerCase();
      if (
        mFamLower === lower ||
        mFamLower === strippedLower ||
        mFamLower.replace(/[-_\s]+/g, " ").trim() === strippedNorm
      ) {
        return mFam;
      }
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

function lookupRouteEntryForKey(routeMap, candidateKey) {
  if (!routeMap || !candidateKey) return null;
  const clean = String(candidateKey).trim();
  const lower = clean.toLowerCase();
  const norm = lower.replace(/[-_\s]+/g, " ").trim();
  if (routeMap[clean]) return { key: clean, routeSpec: routeMap[clean] };
  if (routeMap[lower]) return { key: lower, routeSpec: routeMap[lower] };
  for (const [k, v] of Object.entries(routeMap)) {
    const kl = String(k || "").trim().toLowerCase();
    if (kl === lower || kl.replace(/[-_\s]+/g, " ").trim() === norm) {
      return { key: k, routeSpec: v };
    }
  }
  return null;
}

function stripInternalHelperSuffix(rawModelStr) {
  let s = String(rawModelStr || "").trim();
  s = s.replace(/(?:[-_\s]+(?:sonar|helper|eval|check|guard|router|classifier|summarizer|title|autocomplete|tab|inline))+$/i, "");
  s = s.replace(/(?:[-_\s]+tiered)?(?:[-_\s]+(?:xhigh|high|medium|low|fast|thinking))+$/i, "");
  return s.trim();
}

function isModelVisibleInPool(state, rawModel, baseFamily) {
  const needles = new Set(
    [rawModel, baseFamily].map((x) => String(x || "").trim().toLowerCase()).filter(Boolean)
  );
  for (const acc of Object.values(state?.accounts || {})) {
    for (const m of acc?.cachedQuota?.availableModels || []) {
      const lbl = String(m?.modelId || m?.label || "").trim().toLowerCase();
      if (needles.has(lbl)) return true;
      if (Array.isArray(m?.variantIds) && m.variantIds.some((v) => needles.has(String(v).trim().toLowerCase()))) {
        return true;
      }
    }
  }
  return false;
}

export function resolveInternalHelperRoute(rawModel, baseFamily, state) {
  const routing = state?.routing || {};
  const routeMap = routing.models || {};
  const defaultSpec = String(routing.defaultPolicy || "auto_poll").trim() || "auto_poll";
  const normalizeSpec = (s) => {
    const t = String(s || "").trim();
    return !t || t === "follow_current" ? defaultSpec : t;
  };
  const raw = String(rawModel || "").trim();
  const fam = String(baseFamily || "").trim();
  const rawLower = raw.toLowerCase();
  const rawUpper = raw.toUpperCase();

  const explicit = routeMap[fam] || routeMap[raw] || routeMap[rawLower] || routeMap[rawUpper];
  if (explicit) {
    return { routeSpec: normalizeSpec(explicit), routingFamily: fam || raw, isInternalHelper: false };
  }

  const strippedRaw = stripInternalHelperSuffix(raw);
  if (strippedRaw && strippedRaw.toLowerCase() !== rawLower) {
    const resolvedBase = resolveModelFamily(strippedRaw, state) || strippedRaw;
    const inheritedEntry =
      lookupRouteEntryForKey(routeMap, resolvedBase) ||
      lookupRouteEntryForKey(routeMap, strippedRaw);
    if (inheritedEntry) {
      return {
        routeSpec: normalizeSpec(inheritedEntry.routeSpec),
        routingFamily: inheritedEntry.key,
        isInternalHelper: true
      };
    }
    return {
      routeSpec: defaultSpec === "follow_current" ? "auto_poll" : defaultSpec,
      routingFamily: resolvedBase || fam || raw,
      isInternalHelper: true
    };
  }

  const isLegacyInternal =
    /\bsonar\b|\bflash\b|\blite\b|chat_|tab_|helper|classifier|summarizer|eval|guard/i.test(`${raw} ${fam}`) ||
    (Boolean(raw) && Object.keys(state?.accounts || {}).length > 0 && !isModelVisibleInPool(state, raw, fam));

  return {
    routeSpec: defaultSpec === "follow_current" ? "auto_poll" : defaultSpec,
    routingFamily: fam || raw,
    isInternalHelper: isLegacyInternal
  };
}

export function extractModelDualQuota(quotaObj, matchedModel, familyStr) {
  const now = Date.now();
  const defWk = now + WEEK_PENALTY_MS;
  const grp = findGroupForModel(quotaObj?.quotaGroups || [], String(familyStr || "").toLowerCase());
  const bks = grp?.buckets || [];
  const bWk = bks.find((b) => /weekly|7d/i.test(b.window || b.bucketId || ""));
  const b5h = bks.find((b) => /5h/i.test(b.window || b.bucketId || ""));

  const weeklyPct = Number(matchedModel?.weeklyPct ?? bWk?.remainingPct ?? matchedModel?.remainingPct ?? 100);
  const wkStr = matchedModel?.weeklyResetTime || bWk?.resetTime || matchedModel?.resetTime || "";
  const wkMs = wkStr ? new Date(wkStr).getTime() : defWk;
  const weeklyResetMs = Number.isFinite(wkMs) && wkMs > 0 ? wkMs : defWk;

  const fiveHourPct = Number(matchedModel?.fiveHourPct ?? b5h?.remainingPct ?? weeklyPct);
  const fhStr = matchedModel?.fiveHourResetTime || b5h?.resetTime || wkStr;
  const fhMs = fhStr ? new Date(fhStr).getTime() : weeklyResetMs;
  const fiveHourResetMs = Number.isFinite(fhMs) && fhMs > 0 ? fhMs : weeklyResetMs;

  return { weeklyPct, weeklyResetMs, fiveHourPct, fiveHourResetMs };
}

function collectAccountCandidate(acc, familyStr, thresholdPct) {
  const familyLower = String(familyStr || "").toLowerCase();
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
  if (getActiveQuotaExhaustedEntry(acc, familyStr, matched)) {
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
  const resolved = resolveInternalHelperRoute(rawModel, family, state);
  const routeSpec = resolved.routeSpec;
  const routingFamily = resolved.routingFamily || family;
  const isInternalHelper = Boolean(resolved.isInternalHelper);

  const pool = Object.values(state.accounts || {}).filter(
    (acc) => acc && acc.storedToken?.token && !excludedIds.has(acc.id) && !isAccountRouteBlocked(acc, now)
  );
  if (pool.length === 0) return null;

  const tryPickBest = (list, preferLowerTier = false) => {
    const cands = list.map((acc) => collectAccountCandidate(acc, routingFamily, thresholdPct)).filter(Boolean);
    return rankCandidates(cands, preferLowerTier);
  };

  if (routeSpec.startsWith("account:")) {
    const targetId = routeSpec.slice(8).trim();
    const pinned = pool.find((a) => a.id === targetId);
    if (pinned) {
      const hit = collectAccountCandidate(pinned, routingFamily, thresholdPct);
      if (hit) return { acc: hit.acc, policy: routeSpec, family: routingFamily, isInternalHelper };
    }
    if (!allowFallback) return null;
    const pinnedTier = pinned ? getAccountTierKey(pinned) : "";
    if (pinnedTier) {
      const sameTier = tryPickBest(pool.filter((a) => getAccountTierKey(a) === pinnedTier));
      if (sameTier) return { acc: sameTier.acc, policy: routeSpec, family: routingFamily, isInternalHelper, fallback: true };
    }
  } else if (routeSpec.startsWith("tier:")) {
    const tierKey = routeSpec.slice(5).trim().toLowerCase();
    const matched = tryPickBest(pool.filter((a) => getAccountTierKey(a) === tierKey));
    if (matched) return { acc: matched.acc, policy: routeSpec, family: routingFamily, isInternalHelper };
    if (!allowFallback) return null;
    const fb = tryPickBest(pool, true);
    if (fb) return { acc: fb.acc, policy: routeSpec, family: routingFamily, isInternalHelper, fallback: true };
  }

  const best = tryPickBest(pool, false) || { acc: pool[0] };
  return best?.acc ? { acc: best.acc, policy: routeSpec, family: routingFamily, isInternalHelper } : null;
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
          return (id === fam || hasVar) && !getActiveQuotaExhaustedEntry(a, fam, am) && Number(am.remainingPct ?? 100) > 0;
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
