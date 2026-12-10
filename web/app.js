(() => {
  const state = {
    lang: localStorage.getItem("agy_lang") || (/^zh\b/i.test(navigator.language || "") ? "zh" : "en"),
    theme: localStorage.getItem("agy_theme") || "system",
    expandedIds: new Set(),
    data: null,
    oauthSessionId: ""
  };

  const t = (key) => (window.RELAY_I18N[state.lang] || window.RELAY_I18N.en)[key] || key;

  function applyTheme() {
    let resolved = state.theme;
    if (resolved === "system") {
      resolved = window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    }
    document.documentElement.setAttribute("data-theme", resolved);
  }

  function applyI18nStatic() {
    document.documentElement.lang = state.lang === "zh" ? "zh-CN" : "en";
    document.getElementById("langLabel").textContent = state.lang === "zh" ? "EN" : "中文";
    for (const el of document.querySelectorAll("[data-i18n]")) {
      el.textContent = t(el.getAttribute("data-i18n"));
    }
    for (const el of document.querySelectorAll("[data-i18n-placeholder]")) {
      el.setAttribute("placeholder", t(el.getAttribute("data-i18n-placeholder")));
    }
  }

  function buildAccountScopedGoogleUrl(rawUrl, email = "") {
    const cleanUrl = String(rawUrl || "").trim();
    const cleanEmail = String(email || "").trim();
    if (!cleanUrl || !cleanEmail) return cleanUrl;
    try {
      const parsed = new URL(cleanUrl);
      if (parsed.protocol !== "https:") return cleanUrl;
      const host = parsed.hostname.toLowerCase();
      if (!/(^|\.)google\.com$/i.test(host)) return cleanUrl;
      if (host === "accounts.google.com") {
        if (!parsed.searchParams.has("authuser")) {
          parsed.searchParams.set("authuser", cleanEmail);
        }
        return parsed.toString();
      }
      if (!parsed.searchParams.has("authuser")) {
        parsed.searchParams.set("authuser", cleanEmail);
      }
      const chooser = new URL("https://accounts.google.com/AccountChooser");
      chooser.searchParams.set("Email", cleanEmail);
      chooser.searchParams.set("continue", parsed.toString());
      return chooser.toString();
    } catch {
      return cleanUrl;
    }
  }

  function showToast(msg, isError = false) {
    const el = document.getElementById("toastBanner");
    el.textContent = msg;
    el.className = "inline-alert" + (isError ? " error" : "");
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => el.classList.add("hidden"), 4500);
  }

  async function api(url, method = "GET", body = null) {
    const opts = { method, headers: {} };
    if (body !== null) {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(url, opts);
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && data.authRequired) {
      document.getElementById("mainApp").classList.add("hidden");
      document.getElementById("loginGate").classList.remove("hidden");
      throw new Error("AUTH_REQUIRED");
    }
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  function formatReset(resetTime) {
    if (!resetTime) return "";
    const diff = new Date(resetTime).getTime() - Date.now();
    if (!Number.isFinite(diff) || diff <= 0) return "";
    const mins = Math.floor(diff / 60000);
    const days = Math.floor(mins / 1440);
    const hours = Math.floor((mins % 1440) / 60);
    const remMins = mins % 60;
    const parts = [];
    if (days > 0) parts.push(`${days}${t("dayUnit")}`);
    if (hours > 0) parts.push(`${hours}${t("hourUnit")}`);
    if (days === 0 && remMins > 0) parts.push(`${remMins}${t("minUnit")}`);
    const body = parts.join(" ");
    return state.lang === "zh" ? `${body}${t("resetIn")}` : `${t("resetIn")}${body}`;
  }

  function tierMeta(acc) {
    const code = String(acc.tierCode || "Unknown").toLowerCase();
    if (code === "ultra") return { cls: "ultra", text: "Ultra" };
    if (code === "pro") {
      return acc.tierSubCode === "pro_lite" || acc.paidProRestricted
        ? { cls: "pro-lite", text: "Trial Pro" }
        : { cls: "pro", text: "Paid Pro" };
    }
    if (code === "plus") return { cls: "plus", text: "Plus" };
    if (code === "free") return { cls: "", text: "Free" };
    return { cls: "", text: "Unknown" };
  }

  function groupDisplayTitle(g) {
    const raw = String(g.displayName || g.id || "");
    if (state.lang !== "zh") return raw;
    if (/gemini/i.test(raw) && !/argon/i.test(raw)) return "Gemini 模型";
    if (/claude|gpt/i.test(raw)) return "Claude 和 GPT 模型";
    return raw;
  }

  function createSvgRing(pct) {
    const r = 7;
    const c = 2 * Math.PI * r;
    const clamped = Math.max(0, Math.min(100, Number(pct || 0)));
    const offset = c * (1 - clamped / 100);
    const stroke = clamped >= 50 ? "var(--success)" : clamped >= 15 ? "var(--warn)" : "var(--danger)";
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 18 18");
    svg.setAttribute("class", "ring");
    const bg = document.createElementNS("http://www.w3.org/2000/svg", "circle");
    bg.setAttribute("cx", "9"); bg.setAttribute("cy", "9"); bg.setAttribute("r", String(r));
    bg.setAttribute("class", "ring-bg");
    const fg = document.createElementNS("http://www.w3.org/2000/svg", "circle");
    fg.setAttribute("cx", "9"); fg.setAttribute("cy", "9"); fg.setAttribute("r", String(r));
    fg.setAttribute("class", "ring-fg");
    fg.setAttribute("stroke", stroke);
    fg.setAttribute("stroke-dasharray", String(c));
    fg.setAttribute("stroke-dashoffset", String(offset));
    svg.appendChild(bg);
    svg.appendChild(fg);
    return svg;
  }

  function renderAccounts(data) {
    const list = document.getElementById("accountList");
    const accounts = data.accounts || [];
    document.getElementById("poolHeading").textContent = `${t("poolTitle")} (${accounts.length})`;
    list.innerHTML = "";

    if (accounts.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      const p = document.createElement("p");
      p.textContent = t("emptyPool");
      empty.appendChild(p);
      list.appendChild(empty);
      return;
    }

    for (const acc of accounts) {
      const card = document.createElement("div");
      const expanded = state.expandedIds.has(acc.id);
      card.className = `account-card${expanded ? " expanded" : ""}`;

      const row = document.createElement("div");
      row.className = "account-row";
      row.onclick = (e) => {
        if (e.target.closest("button")) return;
        if (state.expandedIds.has(acc.id)) state.expandedIds.delete(acc.id);
        else state.expandedIds.add(acc.id);
        card.classList.toggle("expanded");
      };

      const left = document.createElement("div");
      left.className = "account-left";
      left.innerHTML = '<svg viewBox="0 0 24 24" class="chev"><path d="M9 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

      const tm = tierMeta(acc);
      const pill = document.createElement("span");
      pill.className = `tier-badge ${tm.cls}`;
      pill.textContent = tm.text;
      left.appendChild(pill);

      const names = document.createElement("div");
      names.className = "account-names";
      const title = document.createElement("span");
      title.className = "account-title";
      title.textContent = acc.email || acc.id;
      names.appendChild(title);
      left.appendChild(names);

      if (acc.lastProbeError || acc.authExpired) {
        const errPill = document.createElement("button");
        errPill.className = "err-pill";
        const cat = acc.authExpired ? "auth_expired" : acc.lastProbeError?.category;
        errPill.textContent = cat === "auth_expired" ? t("errAuthExpired") : cat === "license_3501" ? t("errLicense") : t("errValidation");
        errPill.onclick = () => {
          state.expandedIds.add(acc.id);
          card.classList.add("expanded");
        };
        left.appendChild(errPill);
      }

      const actions = document.createElement("div");
      actions.className = "account-actions";

      const refBtn = document.createElement("button");
      refBtn.className = "btn secondary";
      refBtn.textContent = t("refreshBtn");
      refBtn.onclick = async () => {
        refBtn.disabled = true;
        try {
          await api("/api/accounts/probe", "POST", { id: acc.id });
          await loadStatus(false);
          showToast(t("refreshedMsg"));
        } catch (err) {
          showToast(err.message, true);
        } finally {
          refBtn.disabled = false;
        }
      };

      const delBtn = document.createElement("button");
      delBtn.className = "btn danger";
      delBtn.textContent = t("deleteBtn");
      delBtn.onclick = async () => {
        if (!confirm(t("confirmDelete"))) return;
        await api("/api/accounts/delete", "POST", { id: acc.id });
        await loadStatus(false);
      };

      actions.append(refBtn, delBtn);
      row.append(left, actions);
      card.appendChild(row);

      const clip = document.createElement("div");
      clip.className = "drawer-clip";
      const inner = document.createElement("div");
      inner.className = "drawer-inner";
      const content = document.createElement("div");
      content.className = "drawer-content";

      if (acc.lastProbeError) {
        const eBox = document.createElement("div");
        eBox.className = "err-box";
        const msg = document.createElement("span");
        msg.textContent = acc.lastProbeError.message || "Error";
        eBox.appendChild(msg);
        const errObj = acc.lastProbeError;
        const isAgeVerifyNeed =
          errObj.category === "age_verification_required" ||
          /RESTRICTED_AGE|verified your age|18 years old or older/i.test(`${errObj.reason || ""} ${errObj.message || ""}`);
        const effectiveValidationUrl =
          errObj.validationUrl ||
          (isAgeVerifyNeed ? "https://myaccount.google.com/age-verification" : "");
        if (effectiveValidationUrl) {
          const link = document.createElement("a");
          link.className = "btn primary";
          link.href = buildAccountScopedGoogleUrl(effectiveValidationUrl, acc.email);
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          link.textContent = t("errVerifyBtn");
          eBox.appendChild(link);
        }
        content.appendChild(eBox);
      }

      const groups = acc.cachedQuota?.quotaGroups || [];
      if (groups.length === 0) {
        const emptyQ = document.createElement("div");
        emptyQ.className = "section-hint";
        emptyQ.textContent = t("noQuotaData");
        content.appendChild(emptyQ);
      } else {
        for (const g of groups) {
          const grpEl = document.createElement("div");
          grpEl.className = "quota-group";
          const gt = document.createElement("div");
          gt.className = "quota-group-title";
          gt.textContent = groupDisplayTitle(g);
          grpEl.appendChild(gt);

          const sortedBks = [...(g.buckets || [])].sort((a, b) => (/weekly/i.test(a.window) ? -1 : 1));
          for (const b of sortedBks) {
            const bRow = document.createElement("div");
            bRow.className = "bucket-row";
            const lbl = document.createElement("span");
            lbl.className = "bucket-label";
            lbl.textContent = /weekly/i.test(b.window || b.bucketId) ? t("weeklyLimit") : t("fiveHourLimit");

            const right = document.createElement("div");
            right.className = "bucket-right";
            const txtWrap = document.createElement("div");
            const pctEl = document.createElement("div");
            pctEl.className = "bucket-pct";
            pctEl.textContent = `${t("remaining")} ${b.remainingPct}%`;
            const rstEl = document.createElement("div");
            rstEl.className = "bucket-reset";
            rstEl.textContent = formatReset(b.resetTime);
            txtWrap.append(pctEl, rstEl);
            right.append(txtWrap, createSvgRing(b.remainingPct));

            bRow.append(lbl, right);
            grpEl.appendChild(bRow);
          }
          content.appendChild(grpEl);
        }
      }

      const modelsWrap = document.createElement("div");
      modelsWrap.className = "models-wrap";
      const mHint = document.createElement("span");
      mHint.className = "section-hint";
      mHint.textContent = t("modelsAvailable");
      const chips = document.createElement("div");
      chips.className = "chips";
      const avail = acc.cachedQuota?.availableModels || [];
      if (avail.length === 0) {
        const none = document.createElement("span");
        none.className = "section-hint";
        none.textContent = t("noModels");
        chips.appendChild(none);
      } else {
        for (const m of avail) {
          const ch = document.createElement("span");
          ch.className = "chip";
          ch.textContent = m.label || m.modelId;
          chips.appendChild(ch);
        }
      }
      modelsWrap.append(mHint, chips);
      content.appendChild(modelsWrap);

      inner.appendChild(content);
      clip.appendChild(inner);
      card.appendChild(clip);
      list.appendChild(card);
    }
  }

  function closeAllDropdowns() {
    for (const dd of document.querySelectorAll(".custom-dropdown.open")) {
      dd.classList.remove("open", "drop-up");
    }
  }

  document.addEventListener("click", (e) => {
    if (!e.target.closest(".custom-dropdown")) closeAllDropdowns();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeAllDropdowns();
  });

  const TIER_ORDER = ["free", "plus", "pro_lite", "pro", "ultra"];
  const WEEK_PENALTY_MS = 7 * 24 * 3600 * 1000;

  function formatCountdownShort(resetTime) {
    if (!resetTime) return "";
    const diff = new Date(resetTime).getTime() - Date.now();
    if (!Number.isFinite(diff) || diff <= 0) return "";
    const mins = Math.floor(diff / 60000);
    const days = Math.floor(mins / 1440);
    const hours = Math.floor((mins % 1440) / 60);
    const remMins = mins % 60;
    const parts = [];
    if (days > 0) parts.push(`${days}${t("dayUnit")}`);
    if (hours > 0) parts.push(`${hours}${t("hourUnit")}`);
    if (days === 0 && remMins > 0) parts.push(`${remMins}${t("minUnit")}`);
    return parts.join(" ");
  }

  function getAccountTierKey(acc) {
    const code = String(acc?.tierCode || acc?.cachedQuota?.tierCode || "").toLowerCase();
    if (code === "ultra") return "ultra";
    if (code === "pro") return acc?.tierSubCode === "pro_lite" || acc?.paidProRestricted ? "pro_lite" : "pro";
    if (code === "plus") return "plus";
    if (code === "free") return "free";
    return "";
  }

  function isAccountBlocked(acc) {
    if (!acc || acc.authExpired) return true;
    if (Number(acc.routeBlockedUntil || 0) > Date.now()) return true;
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

  function findModelInAcc(acc, modelKey) {
    const keyLower = String(modelKey || "").toLowerCase();
    for (const m of acc?.cachedQuota?.availableModels || []) {
      const id = String(m.modelId || m.label || "").toLowerCase();
      if (id === keyLower || (Array.isArray(m.variantIds) && m.variantIds.some((v) => String(v).toLowerCase() === keyLower))) {
        return m;
      }
    }
    return null;
  }

  function extractDualQuotaUi(acc, modelKey, matched) {
    const groups = acc?.cachedQuota?.quotaGroups || [];
    const kl = String(modelKey || "").toLowerCase();
    let grp = groups.find((g) => `${g.displayName || ""} ${g.description || ""}`.toLowerCase().includes(kl));
    if (!grp && /claude|gpt/i.test(kl)) grp = groups.find((g) => /claude|gpt/i.test(g.displayName || g.id || ""));
    else if (!grp && /argon/i.test(kl)) grp = groups.find((g) => /argon|gemini/i.test(g.displayName || g.id || ""));
    if (!grp) grp = groups.find((g) => /gemini/i.test(g.displayName || g.id || "")) || groups[0] || null;
    const bks = grp?.buckets || [];
    const bWk = bks.find((b) => /weekly|7d/i.test(b.window || b.bucketId || ""));
    const b5h = bks.find((b) => /5h/i.test(b.window || b.bucketId || ""));
    const defWk = Date.now() + WEEK_PENALTY_MS;
    const weeklyPct = Number(matched?.weeklyPct ?? bWk?.remainingPct ?? matched?.remainingPct ?? 100);
    const weeklyResetTime = matched?.weeklyResetTime || bWk?.resetTime || matched?.resetTime || "";
    const wkMs = weeklyResetTime ? new Date(weeklyResetTime).getTime() : defWk;
    const weeklyResetMs = Number.isFinite(wkMs) && wkMs > 0 ? wkMs : defWk;
    const fiveHourPct = Number(matched?.fiveHourPct ?? b5h?.remainingPct ?? weeklyPct);
    const fiveHourResetTime = matched?.fiveHourResetTime || b5h?.resetTime || weeklyResetTime;
    const fhMs = fiveHourResetTime ? new Date(fiveHourResetTime).getTime() : weeklyResetMs;
    const fiveHourResetMs = Number.isFinite(fhMs) && fhMs > 0 ? fhMs : weeklyResetMs;
    return {
      weeklyPct,
      weeklyResetTime,
      weeklyResetMs,
      fiveHourPct,
      fiveHourResetTime,
      fiveHourResetMs,
      hasDistinct5h: Boolean(b5h)
    };
  }

  function pickAutoCandidateUi(pool, modelKey, thresholdPct, { preferredTier = "", allowFallback = true, excludeId = "" } = {}) {
    const collect = (tierFilter, preferLower = false) => {
      const cands = [];
      for (const acc of pool) {
        if (acc.id === excludeId) continue;
        if (tierFilter && getAccountTierKey(acc) !== tierFilter) continue;
        const matched = findModelInAcc(acc, modelKey);
        if (!matched) continue;
        const dual = extractDualQuotaUi(acc, modelKey, matched);
        if (dual.weeklyPct <= 0 || dual.fiveHourPct <= 0) continue;
        const tr = TIER_ORDER.indexOf(getAccountTierKey(acc));
        cands.push({
          acc,
          matched,
          dual,
          tierRank: tr >= 0 ? tr : TIER_ORDER.length,
          fiveHourAboveThreshold: dual.fiveHourPct > thresholdPct,
          effectiveWeeklyResetMs: dual.weeklyResetMs + (dual.weeklyPct <= thresholdPct ? WEEK_PENALTY_MS : 0),
          fiveHourResetMs: dual.fiveHourResetMs
        });
      }
      cands.sort((a, b) => {
        if (preferLower && a.tierRank !== b.tierRank) return a.tierRank - b.tierRank;
        if (a.fiveHourAboveThreshold !== b.fiveHourAboveThreshold) return a.fiveHourAboveThreshold ? -1 : 1;
        if (Math.abs(a.effectiveWeeklyResetMs - b.effectiveWeeklyResetMs) > 120000) return a.effectiveWeeklyResetMs - b.effectiveWeeklyResetMs;
        if (Math.abs(a.fiveHourResetMs - b.fiveHourResetMs) > 60000) return a.fiveHourResetMs - b.fiveHourResetMs;
        if (b.weeklyPct !== a.weeklyPct) return b.weeklyPct - a.weeklyPct;
        return b.fiveHourPct - a.fiveHourPct;
      });
      return cands[0] || null;
    };

    if (preferredTier) {
      const hit = collect(preferredTier, false);
      if (hit) return { ...hit, fallbackUsed: false };
      if (!allowFallback) return null;
      const fb = collect("", true);
      return fb ? { ...fb, fallbackUsed: true } : null;
    }
    const best = collect("", false);
    return best ? { ...best, fallbackUsed: false } : null;
  }

  function formatQuotaPreview(dual) {
    const wkCd = formatCountdownShort(dual.weeklyResetTime);
    if (dual.hasDistinct5h) {
      return wkCd
        ? `${t("wkShort")} ${dual.weeklyPct}% (${wkCd}) · 5h ${dual.fiveHourPct}%`
        : `${t("wkShort")} ${dual.weeklyPct}% · 5h ${dual.fiveHourPct}%`;
    }
    return wkCd ? `${t("wkShort")} ${dual.weeklyPct}% (${wkCd})` : `${t("wkShort")} ${dual.weeklyPct}%`;
  }

  function shortAccountName(acc) {
    if (!acc) return "";
    return String(acc.email || acc.id).split("@")[0];
  }

  function evaluateRoutePreview(modelKey, routeSpec, eligiblePool, allAccounts, routing) {
    const thresholdPct = Number(routing.lowQuotaThresholdPct ?? 5);
    const allowFallback = routing.tierFallbackToAny !== false;
    const tierLabels = { ultra: "Ultra", pro: "Paid Pro", pro_lite: "Trial Pro", plus: "Plus", free: "Free" };

    if (routeSpec === "auto_poll" || routeSpec.startsWith("tier:")) {
      const tKey = routeSpec.startsWith("tier:") ? routeSpec.slice(5) : "";
      const picked = pickAutoCandidateUi(eligiblePool, modelKey, thresholdPct, { preferredTier: tKey, allowFallback });
      const tLabel = tierLabels[tKey] || tKey;
      const prefix = tKey
        ? (picked?.fallbackUsed
            ? `${tLabel} ${t("subFallbackTag")}`
            : (allowFallback ? `${tLabel}${t("subTierPrioritySuffix")}` : `${t("subTierStrictPrefix")}${tLabel} · `))
        : t("subAutoPrefix");
      if (picked) {
        return {
          text: `${prefix}${shortAccountName(picked.acc)} · ${formatQuotaPreview(picked.dual)}`,
          level: picked.fallbackUsed ? "warn" : "",
          pill: picked.fallbackUsed ? t("pillTierFallback") : ""
        };
      }
      if (tKey) {
        return {
          text: allowFallback ? `${tLabel} · ${t("subNoQuota")}` : t("subNoTierStrict"),
          level: "danger",
          pill: t("pillTierExhausted")
        };
      }
      return { text: `${prefix}${t("subNoQuota")}`, level: "danger", pill: "" };
    }

    if (routeSpec.startsWith("account:")) {
      const targetId = routeSpec.slice(8);
      const target = allAccounts.find((a) => a.id === targetId);
      const isTargetBlocked = Boolean(target && isAccountBlocked(target));
      if (target && !isTargetBlocked) {
        const m = findModelInAcc(target, modelKey);
        if (m) {
          const dual = extractDualQuotaUi(target, modelKey, m);
          if (dual.weeklyPct > 0 && dual.fiveHourPct > 0) {
            return { text: `${shortAccountName(target)} · ${formatQuotaPreview(dual)}`, level: "", pill: "" };
          }
        }
      }
      if (allowFallback) {
        const fb = pickAutoCandidateUi(eligiblePool, modelKey, thresholdPct, {
          preferredTier: target ? getAccountTierKey(target) : "",
          allowFallback: true,
          excludeId: targetId
        });
        if (fb) {
          return {
            text: `${shortAccountName(target) || targetId} ${t(isTargetBlocked ? "subBlockedFallbackTag" : "subFallbackTag")}${shortAccountName(fb.acc)} · ${formatQuotaPreview(fb.dual)}`,
            level: "warn",
            pill: t(isTargetBlocked ? "pillAccBlockedFallback" : "pillAccFallback")
          };
        }
      }
      return {
        text: t("subNoQuota"),
        level: "danger",
        pill: isTargetBlocked ? t("pillAccBlocked") : t("exhaustedTag")
      };
    }
    return { text: "", level: "", pill: "" };
  }

  function renderRouting(data) {
    const routing = data.routing || {};
    const allowFallback = routing.tierFallbackToAny !== false;
    document.getElementById("fallbackToggle").checked = allowFallback;
    document.getElementById("retryToggle").checked = routing.autoRetryOnTransientError !== false;

    const rList = document.getElementById("routingList");
    rList.innerHTML = "";
    const models = data.availableModels || [];
    if (models.length === 0) {
      const hint = document.createElement("div");
      hint.className = "section-hint";
      hint.textContent = t("routingEmpty");
      rList.appendChild(hint);
      return;
    }

    const tierMetaMap = {
      ultra: { badgeCls: "ultra", badgeText: "Ultra" },
      pro: { badgeCls: "pro", badgeText: "Paid Pro" },
      pro_lite: { badgeCls: "pro-lite", badgeText: "Trial Pro" },
      plus: { badgeCls: "plus", badgeText: "Plus" },
      free: { badgeCls: "free", badgeText: "Free" }
    };
    const allAccounts = data.accounts || [];

    for (const m of models) {
      const key = m.label || m.modelId;
      const rawVal = routing.models?.[key] || "auto_poll";
      const curVal = rawVal === "follow_current" ? "auto_poll" : rawVal;

      const eligibleAccounts = allAccounts.filter((a) => findModelInAcc(a, key) && !isAccountBlocked(a));
      const tierSet = new Set(eligibleAccounts.map((a) => getAccountTierKey(a)).filter(Boolean));
      const curTierKey = curVal.startsWith("tier:") ? curVal.slice(5) : "";
      const tierPrefix = allowFallback ? t("routeTierPrefix") : t("routeTierStrictPrefix");

      const opts = [{ value: "auto_poll", label: t("routeAutoPoll"), badgeCls: "", badgeText: "", badgeAfterLabel: false, errText: "" }];
      if (tierSet.size >= 2 || (curTierKey && tierSet.has(curTierKey))) {
        for (const tk of TIER_ORDER) {
          if (!tierSet.has(tk)) continue;
          const tm = tierMetaMap[tk];
          opts.push({ value: `tier:${tk}`, label: tierPrefix, badgeCls: tm.badgeCls, badgeText: tm.badgeText, badgeAfterLabel: true, errText: "" });
        }
      }
      for (const a of eligibleAccounts) {
        const tm = tierMeta(a);
        const matched = findModelInAcc(a, key);
        const dual = extractDualQuotaUi(a, key, matched);
        const isEx = dual.weeklyPct <= 0 || dual.fiveHourPct <= 0;
        opts.push({
          value: `account:${a.id}`,
          label: a.email || a.id,
          badgeCls: tm.cls,
          badgeText: tm.text,
          badgeAfterLabel: false,
          errText: isEx ? t("exhaustedTag") : ""
        });
      }
      if (curVal.startsWith("account:") && !opts.some((o) => o.value === curVal)) {
        const staleAcc = allAccounts.find((a) => `account:${a.id}` === curVal);
        if (staleAcc) {
          const tm = tierMeta(staleAcc);
          const cat = staleAcc.authExpired ? "auth_expired" : staleAcc.lastProbeError?.category;
          const eTxt = (staleAcc.lastProbeError || staleAcc.authExpired)
            ? (cat === "auth_expired" ? t("errAuthExpired") : cat === "license_3501" ? t("errLicense") : t("errValidation"))
            : t("exhaustedTag");
          opts.push({
            value: curVal,
            label: staleAcc.email || staleAcc.id,
            badgeCls: tm.cls,
            badgeText: tm.text,
            badgeAfterLabel: false,
            errText: eTxt
          });
        }
      }

      let activeOpt = opts.find((o) => o.value === curVal) || opts[0];
      const preview = evaluateRoutePreview(key, activeOpt.value, eligibleAccounts, allAccounts, routing);

      const row = document.createElement("div");
      row.className = `route-row${preview.level === "warn" ? " is-fallback" : preview.level === "danger" ? " is-exhausted" : ""}`;

      const left = document.createElement("div");
      left.className = "route-left";
      const titleLine = document.createElement("div");
      titleLine.className = "route-title-line";
      const lbl = document.createElement("span");
      lbl.className = "route-model";
      lbl.textContent = key;
      titleLine.appendChild(lbl);
      if (preview.pill) {
        const pill = document.createElement("span");
        pill.className = `route-pill ${preview.level || "warn"}`;
        pill.textContent = preview.pill;
        titleLine.appendChild(pill);
      }
      const sub = document.createElement("div");
      sub.className = `route-sub${preview.level ? " " + preview.level : ""}`;
      sub.textContent = preview.text;
      left.append(titleLine, sub);

      const dd = document.createElement("div");
      dd.className = "custom-dropdown";
      const trig = document.createElement("button");
      trig.type = "button";
      trig.className = "dropdown-trigger";

      const syncTrigger = (opt) => {
        trig.innerHTML = "";
        const main = document.createElement("span");
        main.className = "dropdown-trigger-main";
        if (opt.badgeText && !opt.badgeAfterLabel) {
          const b = document.createElement("span");
          b.className = `dropdown-badge ${opt.badgeCls}`;
          b.textContent = opt.badgeText;
          main.appendChild(b);
        }
        const txt = document.createElement("span");
        txt.className = "dropdown-trigger-text";
        txt.textContent = opt.badgeAfterLabel && opt.badgeText ? `${opt.label}${opt.badgeText}` : opt.label;
        main.appendChild(txt);
        trig.appendChild(main);
        const arrow = document.createElement("span");
        arrow.innerHTML = '<svg viewBox="0 0 16 16" class="dropdown-arrow"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M4 6l4 4 4-4"/></svg>';
        trig.appendChild(arrow.firstElementChild);
      };
      syncTrigger(activeOpt);

      const menu = document.createElement("div");
      menu.className = "dropdown-menu";

      const renderMenuItems = () => {
        menu.innerHTML = "";
        for (const o of opts) {
          const item = document.createElement("div");
          item.className = `dropdown-option${o.value === activeOpt.value ? " active" : ""}`;
          const oMain = document.createElement("span");
          oMain.className = "dropdown-option-main";
          if (o.badgeText && !o.badgeAfterLabel) {
            const b = document.createElement("span");
            b.className = `dropdown-badge ${o.badgeCls}`;
            b.textContent = o.badgeText;
            oMain.appendChild(b);
          }
          const oLbl = document.createElement("span");
          oLbl.className = "dropdown-option-label";
          oLbl.textContent = o.label;
          oMain.appendChild(oLbl);
          if (o.badgeText && o.badgeAfterLabel) {
            const b = document.createElement("span");
            b.className = `dropdown-badge ${o.badgeCls}`;
            b.textContent = o.badgeText;
            oMain.appendChild(b);
          }
          if (o.errText) {
            const er = document.createElement("span");
            er.className = "dropdown-err-tag";
            er.textContent = o.errText;
            oMain.appendChild(er);
          }
          item.appendChild(oMain);
          const chk = document.createElement("span");
          chk.innerHTML = '<svg viewBox="0 0 16 16" class="dropdown-check"><path fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" d="M3.5 8.5l3 3 6-6.5"/></svg>';
          item.appendChild(chk.firstElementChild);
          item.onclick = async (e) => {
            e.stopPropagation();
            closeAllDropdowns();
            try {
              await api("/api/routing", "POST", { modelId: key, targetSpec: o.value });
              if (state.data?.routing?.models) state.data.routing.models[key] = o.value;
              renderRouting(state.data);
            } catch (err) {
              showToast(err.message, true);
            }
          };
          menu.appendChild(item);
        }
      };
      renderMenuItems();

      trig.onclick = (e) => {
        e.stopPropagation();
        const wasOpen = dd.classList.contains("open");
        closeAllDropdowns();
        if (!wasOpen) {
          const rect = trig.getBoundingClientRect();
          if (window.innerHeight - rect.bottom < 255 && rect.top > 255) {
            dd.classList.add("drop-up");
          }
          dd.classList.add("open");
        }
      };

      dd.append(trig, menu);
      row.append(left, dd);
      rList.appendChild(row);
    }
  }

  async function loadStatus(force = false) {
    try {
      const data = await api(`/api/status${force ? "?force=1" : ""}`);
      state.data = data;
      document.getElementById("loginGate").classList.add("hidden");
      document.getElementById("mainApp").classList.remove("hidden");
      document.getElementById("logoutBtn").classList.toggle("hidden", data.authMode !== "password");
      document.getElementById("proxyStatusText").textContent = `${data.proxyPort} ${t("proxyRunning")}`;
      document.getElementById("endpointHint").textContent = `--cloud_code_endpoint http://<host>:${data.proxyPort}`;
      renderAccounts(data);
      renderRouting(data);
    } catch (err) {
      if (err.message !== "AUTH_REQUIRED") showToast(err.message, true);
    }
  }

  function resetModal() {
    document.getElementById("oauthStep1").classList.remove("hidden");
    document.getElementById("oauthStep2").classList.add("hidden");
    document.getElementById("modalErr").classList.add("hidden");
    document.getElementById("oauthCodeInput").value = "";
    state.oauthSessionId = "";
  }

  async function startOAuthFlow() {
    const btn = document.getElementById("startOAuthBtn");
    const errEl = document.getElementById("modalErr");
    btn.disabled = true;
    errEl.classList.add("hidden");
    try {
      const resp = await api("/api/oauth/start", "POST", {});
      state.oauthSessionId = resp.sessionId;
      document.getElementById("oauthOpenLink").href = resp.authUrl;
      document.getElementById("oauthUrlPreview").textContent = resp.authUrl;
      document.getElementById("oauthStep1").classList.add("hidden");
      document.getElementById("oauthStep2").classList.remove("hidden");
    } catch (err) {
      document.getElementById("oauthStep1").classList.remove("hidden");
      errEl.textContent = err.message;
      errEl.classList.remove("hidden");
    } finally {
      btn.disabled = false;
    }
  }

  document.getElementById("langBtn").onclick = () => {
    state.lang = state.lang === "zh" ? "en" : "zh";
    localStorage.setItem("agy_lang", state.lang);
    applyI18nStatic();
    if (state.data) {
      document.getElementById("proxyStatusText").textContent = `${state.data.proxyPort} ${t("proxyRunning")}`;
      renderAccounts(state.data);
      renderRouting(state.data);
    }
  };

  document.getElementById("themeBtn").onclick = () => {
    const order = ["system", "light", "dark"];
    state.theme = order[(order.indexOf(state.theme) + 1) % order.length];
    localStorage.setItem("agy_theme", state.theme);
    applyTheme();
  };

  document.getElementById("refreshAllBtn").onclick = async () => {
    const btn = document.getElementById("refreshAllBtn");
    btn.disabled = true;
    try {
      await loadStatus(true);
      showToast(t("refreshedMsg"));
    } finally {
      btn.disabled = false;
    }
  };

  document.getElementById("fallbackToggle").onchange = async (e) => {
    try {
      await api("/api/routing", "POST", { tierFallbackToAny: e.target.checked });
      if (state.data?.routing) {
        state.data.routing.tierFallbackToAny = e.target.checked;
        renderRouting(state.data);
      }
    } catch (err) {
      showToast(err.message, true);
    }
  };

  document.getElementById("retryToggle").onchange = (e) =>
    api("/api/routing", "POST", { autoRetryOnTransientError: e.target.checked }).catch((err) => showToast(err.message, true));

  document.getElementById("openAddModalBtn").onclick = () => {
    resetModal();
    document.getElementById("addModal").classList.remove("hidden");
    startOAuthFlow();
  };

  document.getElementById("closeModalBtn").onclick = () => {
    if (state.oauthSessionId) api("/api/oauth/cancel", "POST", { sessionId: state.oauthSessionId }).catch(() => {});
    document.getElementById("addModal").classList.add("hidden");
  };

  document.getElementById("cancelOAuthBtn").onclick = () => document.getElementById("closeModalBtn").click();

  document.getElementById("startOAuthBtn").onclick = () => startOAuthFlow();

  document.getElementById("copyOAuthBtn").onclick = async () => {
    const url = document.getElementById("oauthUrlPreview").textContent;
    if (url) {
      await navigator.clipboard.writeText(url);
      showToast(t("copiedMsg"));
    }
  };

  document.getElementById("submitOAuthBtn").onclick = async () => {
    const btn = document.getElementById("submitOAuthBtn");
    const errEl = document.getElementById("modalErr");
    btn.disabled = true;
    errEl.classList.add("hidden");
    try {
      const code = document.getElementById("oauthCodeInput").value.trim();
      await api("/api/oauth/submit", "POST", { sessionId: state.oauthSessionId, code });
      document.getElementById("addModal").classList.add("hidden");
      resetModal();
      await loadStatus(false);
      showToast(t("boundMsg"));
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove("hidden");
    } finally {
      btn.disabled = false;
    }
  };

  document.getElementById("loginSubmitBtn").onclick = async () => {
    const errEl = document.getElementById("loginErr");
    errEl.classList.add("hidden");
    try {
      await api("/api/auth/login", "POST", { password: document.getElementById("loginPassword").value });
      document.getElementById("loginPassword").value = "";
      await loadStatus(false);
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove("hidden");
    }
  };

  document.getElementById("logoutBtn").onclick = async () => {
    await api("/api/auth/logout", "POST", {});
    document.getElementById("mainApp").classList.add("hidden");
    document.getElementById("loginGate").classList.remove("hidden");
  };

  applyTheme();
  applyI18nStatic();
  loadStatus(false);
})();
