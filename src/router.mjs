import {
  getActiveQuotaExhaustedEntry,
  isOrchestratorModelLabelOrId,
  learnModelsIntoRegistry,
  stripModelVariantSuffix
} from "./quota-probe.mjs";

const WEEK_PENALTY_MS = 7 * 24 * 3600 * 1000;
const FALLBACK_TIER_ORDER = ["free", "plus", "pro_lite", "pro", "ultra"];
const GCP_SIG_BIN_MAGIC = Buffer.from([0x01, 0x8f, 0x3d, 0x6b, 0x5f]);

export function isGcpThoughtSignature(sigVal) {
  if (typeof sigVal !== "string") return false;
  const s = sigVal.trim();
  if (!s) return false;
  if (s.includes("AY89a18") || s.includes("IDxACGAIqQ") || s.includes("CA8QAhgCKk")) {
    return true;
  }
  try {
    const buf = Buffer.from(s, "base64");
    if (buf.length >= 5 && buf.includes(GCP_SIG_BIN_MAGIC)) return true;
  } catch {}
  return false;
}

export function stripThoughtSignaturesFromJson(node, opts = {}) {
  if (!node || typeof node !== "object") return 0;
  const onlyGcpSignatures = Boolean(opts?.onlyGcpSignatures);
  let count = 0;
  if (Array.isArray(node)) {
    for (const item of node) count += stripThoughtSignaturesFromJson(item, opts);
    return count;
  }
  let strippedHere = false;
  for (const key of Object.keys(node)) {
    if (key === "thoughtSignature" || key === "thought_signature") {
      if (!onlyGcpSignatures || isGcpThoughtSignature(node[key])) {
        delete node[key];
        strippedHere = true;
        count += 1;
      }
    } else if (node[key] && typeof node[key] === "object") {
      const sub = stripThoughtSignaturesFromJson(node[key], opts);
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

export function extractOrchestratorTarget(labelOrId) {
  const s = String(labelOrId || "").trim();
  if (!s) return "";
  const parenMatch = /^orchestrator\s*\(([^)]+)\)$/i.exec(s);
  if (parenMatch) {
    return parenMatch[1].trim().toLowerCase();
  }
  if (/orchestrator.*g1-pro|^orchestrator-argon$/i.test(s)) {
    return "argon";
  }
  const slugMatch = /orchestrator[-_]([a-z0-9][a-z0-9._-]*)$/i.exec(s);
  if (slugMatch) {
    const raw = slugMatch[1]
      .toLowerCase()
      .replace(/^g\d+[-_](?=[a-z])/i, "")
      .replace(/[-_]+/g, " ")
      .trim();
    return raw === "pro" ? "argon" : raw;
  }
  return "";
}

function matchesModelTargetTokens(text, target) {
  const cleanTarget = String(target || "").trim().toLowerCase();
  if (!cleanTarget) return false;
  const tokens = cleanTarget.split(/[^a-z0-9.]+/i).filter(Boolean);
  if (tokens.length === 0) return false;
  const hay = String(text || "");
  return tokens.every((tok) => {
    const escaped = tok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^a-z0-9.])${escaped}([^a-z0-9.]|$)`, "i").test(hay);
  });
}

export function resolveUnderlyingModelFamilyForOrchestrator(labelOrId, state = null) {
  const raw = String(labelOrId || "").trim();
  if (!raw) return "";
  const stripped = stripModelVariantSuffix(raw);
  const spacedMatch = /^orchestrator\s+([^(].+)$/i.exec(stripped);
  if (spacedMatch) {
    const inner = stripModelVariantSuffix(spacedMatch[1]);
    if (inner && !isOrchestratorModelLabelOrId(inner)) return inner;
  }
  if (/^model_placeholder_m537$/i.test(stripped)) return "Gemini 4 Neon";
  if (/^model_placeholder_m668$|orchestrator.*g1-pro|^orchestrator-argon$/i.test(stripped)) {
    return "Gemini 4 Argon";
  }
  const target = extractOrchestratorTarget(stripped);
  if (!target) return "";
  if (/^neon$/i.test(target)) return "Gemini 4 Neon";
  if (/^argon$/i.test(target)) return "Gemini 4 Argon";
  if (/^hydrogen$/i.test(target)) return "Gemini 4 Hydrogen";
  if (/^carbon$/i.test(target)) return "Gemini 4 Carbon";
  if (/^(?:gemini\s*3\.8\s*)?flash$/i.test(target)) return "Gemini 3.8 Flash";
  if (/^(?:claude\s*)?opus[\s._-]*5[._-]*5$/i.test(target)) return "Claude Opus 5.5";
  if (/^(?:claude\s*)?sonnet[\s._-]*5[._-]*5$/i.test(target)) return "Claude Sonnet 5.5";

  const dynReg = state?.meta?.dynamicModelRegistry || {};
  const catalog = Array.isArray(dynReg.clientCatalog) ? dynReg.clientCatalog : [];
  for (const item of catalog) {
    if (item?.label && !isOrchestratorModelLabelOrId(item.label) && matchesModelTargetTokens(item.label, target)) {
      return stripModelVariantSuffix(item.label);
    }
  }
  for (const acc of Object.values(state?.accounts || {})) {
    for (const m of acc?.cachedQuota?.availableModels || []) {
      const lbl = stripModelVariantSuffix(m?.label || m?.modelId || "");
      if (lbl && !isOrchestratorModelLabelOrId(lbl) && matchesModelTargetTokens(lbl, target)) {
        return lbl;
      }
    }
  }
  return "";
}

export function isArgonGatedLabelOrId(labelOrId) {
  return /\bargon\b|orchestrator.*g1-pro|\bmodel_placeholder_m(417|418|419|421|668)\b|^orchestrator-argon$/i.test(
    String(labelOrId || "").trim()
  );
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
  const unwrapOrch = (val) => {
    const clean = stripModelVariantSuffix(val);
    if (!clean) return "";
    if (isOrchestratorModelLabelOrId(clean)) {
      return resolveUnderlyingModelFamilyForOrchestrator(clean, state) || clean;
    }
    return clean;
  };
  if (isOrchestratorModelLabelOrId(s)) {
    const directOrch = resolveUnderlyingModelFamilyForOrchestrator(s, state);
    if (directOrch) return directOrch;
  }

  const stripped = stripModelVariantSuffix(s);
  const strippedLower = stripped.toLowerCase();
  const strippedNorm = strippedLower.replace(/[-_\s]+/g, " ").trim();
  const reg = state?.meta?.dynamicModelRegistry || {};

  if (reg.placeholderToFamily?.[lower]) return unwrapOrch(reg.placeholderToFamily[lower]);
  if (reg.placeholderToFamily?.[strippedLower]) return unwrapOrch(reg.placeholderToFamily[strippedLower]);

  for (const acc of Object.values(state?.accounts || {})) {
    for (const m of acc.cachedQuota?.availableModels || []) {
      const mFam = unwrapOrch(m.label || m.modelId || "");
      if (!mFam || isOrchestratorModelLabelOrId(mFam)) continue;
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
  return unwrapOrch(s) || stripped || s;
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

function resolveActiveFlashRoutingFamily(state) {
  if (isModelVisibleInPool(state, "Gemini 4 Hydrogen", "Gemini 4 Hydrogen")) {
    return "Gemini 4 Hydrogen";
  }
  if (isModelVisibleInPool(state, "Gemini 3.8 Flash", "Gemini 3.8 Flash")) {
    return "Gemini 3.8 Flash";
  }
  for (const acc of Object.values(state?.accounts || {})) {
    for (const m of acc?.cachedQuota?.availableModels || []) {
      const lbl = stripModelVariantSuffix(String(m?.label || m?.modelId || "").trim());
      if (lbl && /gemini.*(?:hydrogen|flash|lite)/i.test(lbl)) {
        return lbl;
      }
    }
  }
  return "Gemini 4 Hydrogen";
}

function resolveFlashHelperRouteSpec(routeMap, activeFlashFamily, defaultSpec) {
  const candidates = [
    routeMap?.[activeFlashFamily],
    routeMap?.["Gemini 4 Hydrogen"],
    routeMap?.["Gemini 3.8 Flash"]
  ];
  for (const spec of candidates) {
    const t = String(spec || "").trim();
    if (t && t !== "follow_current") {
      return t;
    }
  }
  return !defaultSpec || defaultSpec === "follow_current" ? "auto_poll" : defaultSpec;
}

export function resolveInternalHelperRoute(rawModel, baseFamily, state) {
  const routing = state?.routing || {};
  const routeMap = routing.models || {};
  const rawDefault = String(routing.defaultPolicy || "auto_poll").trim() || "auto_poll";
  const defaultSpec = rawDefault === "follow_current" ? "auto_poll" : rawDefault;
  const normalizeSpec = (s) => {
    const t = String(s || "").trim();
    return !t || t === "follow_current" ? defaultSpec : t;
  };
  const raw = String(rawModel || "").trim();
  const fam = String(baseFamily || "").trim();
  const rawLower = raw.toLowerCase();
  const rawUpper = raw.toUpperCase();
  const famLower = fam.toLowerCase();
  const activeFlashFamily = resolveActiveFlashRoutingFamily(state);
  const isFlashLike =
    /^gemini[-_\s0-9.]*(?:flash|lite)/i.test(rawLower) ||
    /^gemini[-_\s0-9.]*(?:flash|lite)/i.test(famLower) ||
    /flash[-_\s]*worker/i.test(rawLower);

  const explicit = routeMap[fam] || routeMap[raw] || routeMap[rawLower] || routeMap[rawUpper];
  if (explicit) {
    const visibleInPool = isModelVisibleInPool(state, raw, fam);
    if (!visibleInPool && isFlashLike) {
      return {
        routeSpec: resolveFlashHelperRouteSpec(routeMap, activeFlashFamily, defaultSpec),
        routingFamily: activeFlashFamily,
        isInternalHelper: true
      };
    }
    if (!visibleInPool && !isArgonGatedLabelOrId(fam || raw)) {
      return { routeSpec: normalizeSpec(explicit), routingFamily: fam || raw, isInternalHelper: true };
    }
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
    if (isFlashLike) {
      return {
        routeSpec: resolveFlashHelperRouteSpec(routeMap, activeFlashFamily, defaultSpec),
        routingFamily: activeFlashFamily,
        isInternalHelper: true
      };
    }
    return {
      routeSpec: defaultSpec,
      routingFamily: resolvedBase || fam || raw,
      isInternalHelper: true
    };
  }

  if (isFlashLike) {
    return {
      routeSpec: resolveFlashHelperRouteSpec(routeMap, activeFlashFamily, defaultSpec),
      routingFamily: activeFlashFamily,
      isInternalHelper: true
    };
  }

  const isLegacyInternal =
    /\bsonar\b|\bflash\b|\blite\b|chat_|tab_|helper|classifier|summarizer|eval|guard/i.test(`${raw} ${fam}`) ||
    (Boolean(raw) && !isArgonGatedLabelOrId(fam || raw) && Object.keys(state?.accounts || {}).length > 0 && !isModelVisibleInPool(state, raw, fam));

  if (isLegacyInternal) {
    return {
      routeSpec: resolveFlashHelperRouteSpec(routeMap, activeFlashFamily, defaultSpec),
      routingFamily: activeFlashFamily,
      isInternalHelper: true
    };
  }

  return {
    routeSpec: defaultSpec,
    routingFamily: fam || raw,
    isInternalHelper: false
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

function collectAccountCandidate(acc, familyStr, thresholdPct, opts = {}) {
  const familyLower = String(familyStr || "").toLowerCase();
  const argonGated = isArgonGatedLabelOrId(familyStr);
  const allowGroupFallback = Boolean(opts?.allowGroupFallback) && !argonGated;
  const quota = acc.cachedQuota;
  if (!quota || typeof quota !== "object") return null;
  const models = quota.availableModels || [];
  const matched = models.find((m) => {
    const id = String(m.modelId || m.label || "").toLowerCase();
    return id === familyLower || (Array.isArray(m.variantIds) && m.variantIds.some((v) => String(v).toLowerCase() === familyLower));
  });
  if (!matched && argonGated && (models.length > 0 || acc.hasArgonAccess === false)) {
    return null;
  }
  if (!matched && familyLower && models.length > 0) {
    if (!allowGroupFallback || !findGroupForModel(quota.quotaGroups, familyLower)) {
      return null;
    }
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
  const argonGated = isArgonGatedLabelOrId(routingFamily);
  const baseAllowGroupFallback =
    !argonGated &&
    (isInternalHelper || (Boolean(routingFamily) && !isModelVisibleInPool(state, rawModel, routingFamily)));

  const pool = Object.values(state.accounts || {}).filter(
    (acc) => acc && acc.storedToken?.token && !excludedIds.has(acc.id) && !isAccountRouteBlocked(acc, now)
  );
  if (pool.length === 0) return null;

  const tryPickBest = (list, preferLowerTier = false, pickOpts = { allowGroupFallback: baseAllowGroupFallback }) => {
    const cands = list.map((acc) => collectAccountCandidate(acc, routingFamily, thresholdPct, pickOpts)).filter(Boolean);
    return rankCandidates(cands, preferLowerTier);
  };

  if (routeSpec.startsWith("account:")) {
    const targetId = routeSpec.slice(8).trim();
    const pinned = pool.find((a) => a.id === targetId);
    if (pinned) {
      const hit = collectAccountCandidate(pinned, routingFamily, thresholdPct, { allowGroupFallback: baseAllowGroupFallback });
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

  let best = tryPickBest(pool, false, { allowGroupFallback: baseAllowGroupFallback });
  if (!best && !baseAllowGroupFallback && !argonGated) {
    best = tryPickBest(pool, false, { allowGroupFallback: true });
  }
  if (!best && !argonGated) {
    const coldAcc = pool.find((a) => !a.cachedQuota);
    if (coldAcc) best = { acc: coldAcc };
  }
  return best?.acc ? { acc: best.acc, policy: routeSpec, family: routingFamily, isInternalHelper } : null;
}

export function patchFetchAvailableModelsWithPool(rawBodyBuf, state) {
  try {
    const payload = JSON.parse(rawBodyBuf.toString("utf8"));
    if (!payload?.models || typeof payload.models !== "object") return rawBodyBuf;
    if (state?.meta?.dynamicModelRegistry) {
      learnModelsIntoRegistry(state, payload);
    }
    const accounts = Object.values(state?.accounts || {}).filter((a) => a && !isAccountRouteBlocked(a));
    if (accounts.length === 0) return rawBodyBuf;
    let changed = false;
    for (const [slug, m] of Object.entries(payload.models)) {
      if (!m || typeof m !== "object" || /disabled$/i.test(slug)) continue;
      const rawDisp = m.displayName || m.label || slug;
      const orchFam =
        isOrchestratorModelLabelOrId(rawDisp) || isOrchestratorModelLabelOrId(slug)
          ? resolveUnderlyingModelFamilyForOrchestrator(rawDisp, state) ||
            resolveUnderlyingModelFamilyForOrchestrator(slug, state)
          : "";
      const fam = (orchFam || stripModelVariantSuffix(rawDisp)).toLowerCase();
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
