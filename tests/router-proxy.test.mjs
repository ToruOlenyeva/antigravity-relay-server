import test from "node:test";
import assert from "node:assert/strict";
import {
  isArgonGatedLabelOrId,
  isGcpThoughtSignature,
  patchFetchAvailableModelsWithPool,
  resolveInternalHelperRoute,
  resolveModelFamily,
  selectAccountForModel,
  stripThoughtSignaturesFromJson
} from "../src/router.mjs";

function makeAccount(id, { pct = 100, models = ["Gemini 4 Neon", "Gemini 4 Hydrogen"], hasArgonAccess = false, exhausted = null } = {}) {
  return {
    id,
    email: id,
    tierCode: "Pro",
    tierSubCode: hasArgonAccess ? "pro" : "pro_lite",
    hasArgonAccess,
    storedToken: { token: { access_token: `tok-${id}` } },
    ...(exhausted ? { quotaExhaustedByModel: exhausted } : {}),
    cachedQuota: {
      tierCode: "Pro",
      availableModels: models.map((m) => ({
        modelId: m,
        label: m,
        variantIds: [m],
        remainingPct: pct,
        weeklyPct: pct,
        fiveHourPct: pct
      })),
      quotaGroups: [
        {
          id: "Gemini Models",
          displayName: "Gemini Models",
          buckets: [{ window: "5h", remainingPct: pct }, { window: "7d", remainingPct: pct }]
        }
      ]
    }
  };
}

test("stripThoughtSignaturesFromJson with onlyGcpSignatures preserves consumer signatures and removes GCP ones", () => {
  const gcpMagicBin = Buffer.from([0xaa, 0x01, 0x8f, 0x3d, 0x6b, 0x5f, 0xbb]).toString("base64");
  const payload = {
    request: {
      contents: [
        {
          role: "model",
          parts: [
            { thought: true, thoughtSignature: "AY89a18gcp-prefixed" },
            { functionCall: { name: "run_command", args: {} }, thought_signature: "CONSUMER_PERSONAL_TINK_SIG_12345" },
            { functionCall: { name: "read_file", args: {} }, thoughtSignature: "IDxACGAIqQ_GCP_SIG" },
            { text: "ok", thought_signature: "CA8QAhgCKk_GCP_SIG2" },
            { text: "magic", thoughtSignature: gcpMagicBin }
          ]
        }
      ]
    }
  };

  const stripped = stripThoughtSignaturesFromJson(payload, { onlyGcpSignatures: true });
  assert.equal(stripped, 4);
  assert.equal(isGcpThoughtSignature("CONSUMER_PERSONAL_TINK_SIG_12345"), false);
  const parts = payload.request.contents[0].parts;
  assert.equal(parts.length, 4);
  assert.equal(parts[0].functionCall.name, "run_command");
  assert.equal(parts[0].thought_signature, "CONSUMER_PERSONAL_TINK_SIG_12345");
  assert.equal(parts[1].functionCall.name, "read_file");
  assert.equal(parts[1].thoughtSignature, undefined);
  assert.equal(parts[2].thought_signature, undefined);
  assert.equal(parts[3].thoughtSignature, undefined);
});

test("Orchestrator resolution and Argon gating prevent routing Argon to accounts without Argon access", () => {
  const noArgonAcc = makeAccount("lite@example.com", {
    pct: 100,
    models: ["Gemini 4 Neon", "Gemini 4 Hydrogen"],
    hasArgonAccess: false
  });
  const argonAcc = makeAccount("full@example.com", {
    pct: 90,
    models: ["Gemini 4 Neon", "Gemini 4 Hydrogen", "Gemini 4 Argon"],
    hasArgonAccess: true
  });

  const state = {
    accounts: {
      [noArgonAcc.id]: noArgonAcc,
      [argonAcc.id]: argonAcc
    },
    routing: {
      defaultPolicy: "auto_poll",
      tierFallbackToAny: true,
      lowQuotaThresholdPct: 5,
      models: {
        "Gemini 4 Neon": `account:${noArgonAcc.id}`
      }
    },
    meta: { dynamicModelRegistry: { labelToSlug: {}, placeholderToSlug: {}, placeholderToFamily: {} } }
  };

  assert.equal(resolveModelFamily("gemini-pro-orchestrator-neon", state), "Gemini 4 Neon");
  assert.equal(resolveModelFamily("gemini-pro-orchestrator-g1-pro", state), "Gemini 4 Argon");
  assert.equal(isArgonGatedLabelOrId("gemini-pro-orchestrator-g1-pro"), true);

  const neonPick = selectAccountForModel("gemini-pro-orchestrator-neon", state);
  assert.equal(neonPick?.acc.id, noArgonAcc.id);
  assert.equal(neonPick?.family, "Gemini 4 Neon");

  const argonPick = selectAccountForModel("gemini-pro-orchestrator-g1-pro", state);
  assert.equal(argonPick?.acc.id, argonAcc.id);
  assert.equal(argonPick?.family, "Gemini 4 Argon");

  const onlyNoArgonState = { ...state, accounts: { [noArgonAcc.id]: noArgonAcc } };
  assert.equal(selectAccountForModel("gemini-pro-orchestrator-g1-pro", onlyNoArgonState), null);
});

test("Internal helper models inherit Gemini 4 Hydrogen policy and exhausted pool returns null instead of pool[0]", () => {
  const exhaustedAcc = makeAccount("empty@example.com", {
    pct: 0,
    models: ["Gemini 4 Hydrogen", "Gemini 4 Neon"]
  });
  const backupAcc = makeAccount("backup@example.com", {
    pct: 80,
    models: ["Gemini 4 Hydrogen", "Gemini 4 Neon"]
  });

  const state = {
    accounts: {
      [exhaustedAcc.id]: exhaustedAcc,
      [backupAcc.id]: backupAcc
    },
    routing: {
      defaultPolicy: "auto_poll",
      tierFallbackToAny: true,
      lowQuotaThresholdPct: 5,
      models: {
        "Gemini 4 Hydrogen": `account:${backupAcc.id}`
      }
    },
    meta: { dynamicModelRegistry: { labelToSlug: {}, placeholderToSlug: {}, placeholderToFamily: {} } }
  };

  const helper = resolveInternalHelperRoute("gemini-3.5-flash-lite", "gemini-3.5-flash-lite", state);
  assert.equal(helper.isInternalHelper, true);
  assert.equal(helper.routingFamily, "Gemini 4 Hydrogen");
  assert.equal(helper.routeSpec, `account:${backupAcc.id}`);

  const sonarHelper = resolveInternalHelperRoute("gemini-4-hydrogen-sonar", "gemini-4-hydrogen-sonar", state);
  assert.equal(sonarHelper.isInternalHelper, true);
  assert.equal(sonarHelper.routingFamily, "Gemini 4 Hydrogen");

  const exhaustedState = {
    ...state,
    accounts: { [exhaustedAcc.id]: exhaustedAcc }
  };
  assert.equal(selectAccountForModel("Gemini 4 Neon", exhaustedState), null);
});

test("patchFetchAvailableModelsWithPool resolves Orchestrator models and learns dynamic registry entries", () => {
  const acc = makeAccount("pool@example.com", { pct: 100, models: ["Gemini 4 Neon"] });
  const state = {
    accounts: { [acc.id]: acc },
    meta: {
      dynamicModelRegistry: {
        labelToSlug: {},
        placeholderToSlug: {},
        placeholderToFamily: {}
      }
    }
  };

  const rawBuf = Buffer.from(
    JSON.stringify({
      models: {
        "gemini-pro-orchestrator-neon": {
          displayName: "Orchestrator (Neon)",
          quotaInfo: { remainingFraction: 0 }
        },
        "gemini-4-neon-high": {
          displayName: "Gemini 4 Neon (High)",
          quotaInfo: { remainingFraction: 0.5 }
        }
      }
    }),
    "utf8"
  );

  const patched = JSON.parse(patchFetchAvailableModelsWithPool(rawBuf, state).toString("utf8"));
  assert.equal(patched.models["gemini-pro-orchestrator-neon"].quotaInfo.remainingFraction, 1);
  assert.equal(state.meta.dynamicModelRegistry.labelToSlug["gemini 4 neon"], "gemini-4-neon-high");
});
