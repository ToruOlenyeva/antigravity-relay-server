[English](ARCHITECTURE.en.md) | [简体中文](ARCHITECTURE.md)

# Antigravity Relay Server Architecture Specification

This document details the decoupled microservice architecture of `Antigravity Relay Server`, including the equal-pool account model, CloudCode quota probe matrix, weekly and 5-hour dual-layer routing engine, lossless `thoughtSignature` scrubbing, read-only ELF64 OAuth extraction, AES-256-GCM encryption at rest, and HTTP/proxy interface contracts.

## 1. Decoupled Microservice Topology

`antigravity-relay-server` targets <b>Google Antigravity CLI (`agy` / `agy acp`)</b> across Linux, Docker, and headless ACP hosts. Written in pure Node.js 22 ESM with zero external npm dependencies, it runs completely decoupled from `open-terminal` or any specific ACP host frontend, and never requires mounting `/var/run/docker.sock`:

- <b>Control Plane (`UI_PORT=8089`)</b>: Serves the bilingual static Web console (`web/`) and REST API (`src/api.mjs`), orchestrating Google OAuth 2.0 + PKCE enrollment, quota probing, account management, and per-model routing configuration.
- <b>Data Plane (`PROXY_PORT=8091`)</b>: Runs a transparent HTTP CloudCode router (`src/cloudcode-proxy.mjs`) that accepts traffic from any `agy acp` instance started with `--cloud_code_endpoint http://<host>:8091`, rewriting `Authorization: Bearer <token>` and companion project IDs dynamically before forwarding to `https://daily-cloudcode-pa.googleapis.com`.

### 1.1 Repository Layout

```
antigravity-relay-server/
├── .github/workflows/
│   └── docker-publish.yml       # Docker image build workflow
├── assets/
│   ├── logo.svg                 # Flat vector brand mark
│   ├── preview-en.png           # Redacted English UI screenshot
│   └── preview-zh.png           # Redacted Chinese UI screenshot
├── docs/
│   ├── ARCHITECTURE.en.md       # English architecture specification
│   └── ARCHITECTURE.md          # Chinese architecture specification
├── src/
│   ├── api.mjs                  # Web UI static server and REST API (8089)
│   ├── auth-guard.mjs           # Dual auth modes (proxy / password + HMAC cookie)
│   ├── cloudcode-proxy.mjs      # CloudCode protocol proxy router (8091)
│   ├── config.mjs               # Environment configuration loader
│   ├── main.mjs                 # Service bootstrap and graceful shutdown
│   ├── oauth-elf.mjs            # ELF64 OAuth extractor and PKCE/token lifecycle
│   ├── quota-probe.mjs          # loadCodeAssist / retrieveUserQuotaSummary prober
│   ├── router.mjs               # Reset-window account selector and body scrubber
│   └── vault.mjs                # AES-256-GCM vault and atomic state persistence
├── web/
│   ├── app.js                   # Zero-build frontend state sync and renderer
│   ├── i18n.js                  # Bilingual English / Chinese translation dictionary
│   ├── index.html               # Compact dashboard shell
│   └── styles.css               # Light/dark theme and CSS Grid accordion styles
├── docker-compose.example.yml   # Example Docker Compose manifest
├── Dockerfile                   # Minimal node:22-alpine container build
├── LICENSE                      # MIT License
├── package.json                 # Node.js 22+ zero-dependency package manifest
├── README.en.md                 # English documentation
├── README.md                    # Chinese documentation
└── relay-config.example.json    # Redacted sample configuration file
```

```
+-----------------------------------------------------------------------+
|             Any ACP Host or CLI (Completely Decoupled)                |
|   [Open-Terminal]      [Zed / JetBrains]      [Linux CLI / SSH]       |
|         |                      |                      |               |
+---------|----------------------|----------------------|---------------+
          | --cloud_code_endpoint http://<relay>:8091   |
          v                                             |
+-----------------------------------------------------------------------+
|         Antigravity Relay Server Container (Zero docker.sock)         |
|  +-----------------------------------------------------------------+  |
|  | Data Plane: CloudCode Proxy (:8091)                             |  |
|  | - Empty pool: transparent passthrough to CloudCode upstream     |  |
|  | - Pooled: route by model policy + rewrite Bearer & project ID   |  |
|  | - Strip JSON thoughtSignature + 429/5xx abort-safe backoff      |  |
|  | - Patch fetchAvailableModels with pooled models when at 0%      |  |
|  +-----------------------------------------------------------------+  |
|  +-----------------------------------------------------------------+  |
|  | Control Plane: Web Console (:8089) + AES-256-GCM Encrypted Vault |  |
|  | - AUTH_MODE=proxy (Authentik/Caddy) or password (HMAC cookie)   |  |
|  | - ELF64 .rodata/.text RIP-relative LEA OAuth client resolver    |  |
|  +-----------------------------------------------------------------+  |
+-----------------------------------------------------------------------+
```

## 2. Quota Probe Matrix, Routing Policies & Protocol Rewriting

### 2.1 Tier Classification & Quota Parsing (`src/quota-probe.mjs`)

1. <b>Accurate Tier Detection</b>: Sequentially queries `loadCodeAssist` and `retrieveUserQuotaSummary` to classify accounts into `Paid Pro`, `Trial Pro` (`pro_lite` / restricted flag), `Free`, `Ultra`, `Plus`, and `Unknown`.
2. <b>Go `proto3` Omitted Zero-Fraction Handling</b>: Upstream Go `proto3` responses omit `remainingFraction` once a quota bucket drops to zero. When a bucket includes `resetTime` without `remainingFraction`, the prober resolves it explicitly as `0%` instead of mistaking exhaustion for `100%`.
3. <b>Structured Errors & Trusted Verification Allowlist</b>: Account failures such as `403 VALIDATION_REQUIRED` populate `lastProbeError`; extracted `validationUrl` values are clickable only when matching trusted Google origins (`accounts.google.com`, `myaccount.google.com`, `support.google.com`, `one.google.com`, `payments.google.com`, `families.google.com`).

### 2.2 Equal Account Pool & Dual-Layer Selection (`src/router.mjs`)

- <b>No Primary/Secondary Hierarchy</b>: Every account operates as an equal pool node. Removing all accounts places the proxy into `passthrough` mode rather than failing client connections.
- <b>Per-Model Routing Policies</b>:
  - `auto_poll`: Automatically ranks healthy eligible accounts by 5h threshold, weekly reset timing, and 5h reset timing, failing over automatically on exhaustion or rate limits.
  - `tier:<key>`: Restricts candidate accounts to a specific membership tier, with optional cross-tier fallback when `tierFallbackToAny` is enabled.
  - `account:<id>`: Pins traffic for a model to one explicit account.
- <b>Lossless Rewriting</b>: Recursively removes mismatched `thoughtSignature` fields before inference requests, monitors client disconnects via `res.on("close")` (avoiding premature abort when request body ends), and patches `fetchAvailableModels` responses with pooled models so clients remain unblocked when one account hits zero quota.

## 3. Security Cryptography & Zero-Hardcoded OAuth Extraction

### 3.1 ELF64 `.rodata` + `.text` RIP-Relative Pairing (`src/oauth-elf.mjs`)

Go binaries compile string literals into length-sorted `.rodata` pools, often separating an OAuth client ID and its 35-byte consumer secret by more than 800 KB. Instead of brittle adjacent-byte scanning, `src/oauth-elf.mjs` correlates code references directly:

1. Parses ELF64 section headers on the `agy` binary at `AGY_BINARY_PATH` (prefer a read-only directory mount `/path/to/.local/bin:/opt/agy-bin:ro` with `/opt/agy-bin/agy` so host `agy update` inode replacements take effect without container restarts) to read `.rodata` and `.text` virtual base addresses (`vaddr`), file offsets, and sizes.
2. Streams `.rodata` in 4 MB chunks to index virtual addresses for consumer client IDs (`idByAddr`) and 35-character consumer secrets (`secByAddr`).
3. Streams `.text` machine code scanning x86-64 RIP-relative `LEA` instructions (`0x48`/`0x4C` REX + `0x8D` + `ModR/M` `[rip + disp32]`) to compute `target = text.vaddr + pc + 7 + disp32`.
4. Matches the closest `ID` and `SEC` load pair within `<= 256` bytes in `.text`. Deployments on non-x86 architectures or without binary mounts can override credentials cleanly via `OAUTH_CLIENT_ID` and `OAUTH_CLIENT_SECRET`.

### 3.2 Encrypted Token Vault & Dual Auth Guard (`src/vault.mjs` / `src/auth-guard.mjs`)

- <b>AES-256-GCM at Rest with Atomic Saves</b>: On initialization, a 32-byte random key is generated via CSPRNG and written to `vault.key` (`0600`). Refresh tokens are encrypted individually with random 12-byte IVs inside `relay-state.json` using temporary file + atomic `rename`.
- <b>Authentication Modes</b>:
  - `AUTH_MODE=proxy`: Delegates authentication to upstream edge proxies (Authentik / Authelia / Caddy `forward_auth`) while omitting redundant in-app password gates.
  - `AUTH_MODE=password`: Enforces HMAC-SHA256 signed `HttpOnly` session cookies for `/api/` endpoints using `crypto.timingSafeEqual` against `AUTH_PASSWORD`.

## 4. Environment Reference, API Contract & Host Integration

### 4.1 Configuration Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `UI_PORT` | `8089` | Web console and management API port |
| `PROXY_PORT` | `8091` | Transparent CloudCode router listening port |
| `DATA_DIR` | `/data` | Directory holding `vault.key` and `relay-state.json` |
| `AUTH_MODE` | `password` | `proxy` (trusted forward-auth) or `password` (built-in login) |
| `AUTH_PASSWORD` | empty | Recommended when `AUTH_MODE=password`; if left unset, generates a random ephemeral password per boot via CSPRNG and prints it to startup logs |
| `AGY_BINARY_PATH` | `/opt/agy` | Path to read-only mounted `agy` ELF64 binary (in Docker, prefer a directory mount with `/opt/agy-bin/agy` for zero-restart host updates) |
| `OAUTH_CLIENT_ID` | empty | Optional explicit OAuth Client ID override |
| `OAUTH_CLIENT_SECRET` | empty | Optional explicit OAuth Client Secret override |
| `UPSTREAM_HOST` | `daily-cloudcode-pa.googleapis.com` | Upstream CloudCode host |
| `PROBE_CONCURRENCY` | `2` | Maximum concurrent background quota probes |

### 4.2 Control Plane HTTP REST Endpoints

| Endpoint | Auth | Purpose |
| :--- | :--- | :--- |
| `GET /api/health` | Public | Returns liveness, `authMode`, `oauthReady`, and proxy counters |
| `GET /api/status` | Protected | Returns sanitized accounts, quota buckets, models, and routing; `?force=1` re-probes |
| `POST /api/oauth/start` | Protected | Creates a PKCE session and returns the Google OAuth URL |
| `POST /api/oauth/submit` | Protected | Exchanges callback URL or authorization `code` and encrypts into vault |
| `POST /api/accounts/import` | Protected | Imports existing `antigravity-oauth-token` JSON payloads |
| `POST /api/accounts/delete` | Protected | Removes account; enters transparent passthrough when pool hits zero |
| `POST /api/routing` | Protected | Persists fallback/retry toggles or per-model routing policies |
