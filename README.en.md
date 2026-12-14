[English](README.en.md) | [简体中文](README.md)

<div align="center">
  <img src="assets/logo.svg" alt="Antigravity Relay Server Logo" width="72" height="72" />
  <h1>Antigravity Relay Server</h1>
  <p>
    <b>Standalone, Zero-Dependency Multi-Account Quota Monitor & CloudCode Router Service</b><br>
    Framework-agnostic for any Antigravity ACP host or CLI · Equal account pool, inline quota rings, dual-layer reset routing, and 429 auto-retry
  </p>
  <p>
    <a href="https://antigravity.google/"><img src="https://img.shields.io/badge/Antigravity%20CLI-ACP%20Server-4285F4?style=flat-square&logo=google&logoColor=white" alt="Antigravity CLI ACP Server" /></a>
    <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-22%2B-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js 22+" /></a>
    <a href="Dockerfile"><img src="https://img.shields.io/badge/Docker-Alpine%20~20MB-2496ED?style=flat-square&logo=docker&logoColor=white" alt="Docker Alpine" /></a>
    <a href="docs/ARCHITECTURE.en.md"><img src="https://img.shields.io/badge/Dependencies-Zero-brightgreen?style=flat-square" alt="Zero Dependencies" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-orange?style=flat-square" alt="MIT License" /></a>
    <a href="https://github.com/ToruOlenyeva/antigravity-relay-server/stargazers"><img src="https://img.shields.io/github/stars/ToruOlenyeva/antigravity-relay-server?style=flat-square&logo=github" alt="GitHub Stars" /></a>
  </p>
</div>

> <b>Decouple account pooling and quota routing from every ACP runtime</b>: A standalone credential vault and <code>CloudCode</code> reverse proxy purpose-built for <b>Google Antigravity CLI (<code>agy</code> / <code>agy acp</code>)</b> on Linux, Docker, and headless servers (for the desktop sidebar companion plugin, see <a href="https://github.com/ToruOlenyeva/antigravity-relay">Antigravity Relay</a>). Zero coupling to <code>open-terminal</code>, zero <code>docker.sock</code> mount required, and zero primary/secondary slot hierarchy—any ACP client launching <code>agy acp --cloud_code_endpoint http://&lt;host&gt;:8091</code> transparently shares the unified pool, quota telemetry, <code>thoughtSignature</code> scrubbing, and seamless failover.

<div align="center">
  <img src="assets/preview-en.png" width="840" alt="Antigravity Relay Server Console Preview" />
</div>

---

## ✨ Key Features

- <b>Strict Microservice Decoupling · Works with Any ACP Host</b>: Built with pure Node.js 22 ESM and <b>Zero External npm Dependencies</b> (~20 MiB container RAM); works seamlessly with Open-Terminal, Zed, JetBrains, bare Linux CLI, or custom ACP harnesses.
- <b>Equal Account Pool · Zero-Account Transparent Passthrough</b>: No primary/secondary slots or manual slot IDs; every account joins as an equal node identified directly by its Google email. If all accounts are removed, port <code>8091</code> transparently forwards traffic directly to upstream Google CloudCode.
- <b>Accurate Tier Classification, Inline Quota Rings & 403 Drawers</b>: Uses native <code>loadCodeAssist</code> and <code>retrieveUserQuotaSummary</code> probes to distinguish <code>Paid Pro</code>, <code>Trial Pro</code>, <code>Free</code>, <code>Ultra</code>, <code>Plus</code>, and <code>Unknown</code>; honors <code>proto3</code> omitted zero-value fractions (<code>0%</code>), renders weekly and 5-hour progress rings inline, and surfaces trusted verification links on <code>403</code> drawers.
- <b>Weekly + 5h Dual-Layer Routing & Zero-Reload Switching</b>: Configure per-model policies including Auto Poll Eligible, Prefer Tier (<code>Paid Pro</code> / <code>Trial Pro</code> / <code>Free</code>), or Pin Account, backed by an exhaustion fallback toggle and abort-safe backoff retry on <code>429</code> / <code>5xx</code> / transient network errors.
- <b>Lossless Protocol Rewriting & Model List Unlock</b>: Strips mismatched JSON <code>thoughtSignature</code> fields across account hops, rewrites private companion project IDs dynamically, and patches <code>fetchAvailableModels</code> with pooled models when an individual account hits zero remaining quota.
- <b>Dynamic ELF64 OAuth Extraction & AES-256-GCM Vault</b>: Read-only mount the host <code>agy</code> binary (<code>:ro</code>) to resolve consumer OAuth client credentials via ELF64 <code>.rodata</code> string discovery paired with <code>.text</code> RIP-relative <code>LEA</code> analysis (or supply env overrides); all refresh tokens are encrypted at rest with <b>AES-256-GCM</b>.
- <b>Dual Auth Modes & Port Isolation</b>: Choose <code>AUTH_MODE=proxy</code> behind Authentik / Authelia / Caddy Passkey forward-auth, or <code>AUTH_MODE=password</code> with timing-safe verification and HMAC-SHA256 <code>HttpOnly</code> session cookies.

---

## 🔄 Core Workflow & Decoupled Topology

```mermaid
flowchart TD
    subgraph Hosts["Any ACP Host or CLI (Independent Runtimes)"]
        H1["Open-Terminal Container"]
        H2["Zed / JetBrains / IDE"]
        H3["Linux CLI (agy acp)"]
    end

    H1 -- "--cloud_code_endpoint http://antigravity-relay-server:8091" --> P
    H2 -- "--cloud_code_endpoint http://127.0.0.1:8091" --> P
    H3 -- "--cloud_code_endpoint http://relay-host:8091" --> P

    subgraph Relay["Antigravity Relay Server Container (No docker.sock)"]
        P["8091 CloudCode Protocol Router"]
        W["8089 Bilingual Web Console (proxy / password guard)"]
        V["AES-256-GCM Encrypted Vault + Read-Only ELF64 OAuth Extractor"]
        P <--> V
        W <--> V
    end

    P -- "0-account passthrough OR model routing + signature scrub + 429 retry" --> UP["Google CloudCode / OAuth2 Upstream"]
```

---

## 🚀 Quick Deployment

### Option 1: Docker Compose (Recommended)

Copy the example compose manifest, pick your authentication mode, and read-only mount your existing <code>agy</code> binary:

```bash
git clone https://github.com/ToruOlenyeva/antigravity-relay-server.git
cd antigravity-relay-server
cp docker-compose.example.yml docker-compose.yml
docker compose up -d --build
```

Reference configuration inside <code>docker-compose.example.yml</code>:

```yaml
services:
  antigravity-relay-server:
    build: .
    container_name: antigravity-relay-server
    restart: always
    environment:
      TZ: Asia/Shanghai
      UI_PORT: "8089"
      PROXY_PORT: "8091"
      DATA_DIR: /data
      AUTH_MODE: proxy                  # proxy (trusted forward-auth) or password (HMAC session cookie)
      # AUTH_PASSWORD: "change-me"     # Required when AUTH_MODE=password
      AGY_BINARY_PATH: /opt/agy-bin/agy # Or override via OAUTH_CLIENT_ID / OAUTH_CLIENT_SECRET
    ports:
      - "127.0.0.1:8089:8089"           # Bind Web UI to loopback behind Caddy / Nginx + Authentik
      - "127.0.0.1:8091:8091"           # Loopback-only for host-local CLI or host-network containers (NEVER bind 0.0.0.0)
    volumes:
      - ./data:/data                    # Stores encrypted accounts vault + generated 32-byte key
      - /path/to/.local/bin:/opt/agy-bin:ro # Read-only directory mount avoids stale inode after host agy updates
    networks:
      - relay-net
```

### Option 2: Standalone Node.js Runtime (Zero Dependencies)

Requires Node.js <code>&gt;= 22</code> without installing external npm packages:

<b>macOS / Linux (Bash)</b>:
```bash
UI_PORT=8089 PROXY_PORT=8091 AUTH_MODE=password AUTH_PASSWORD="your-strong-password" \
  DATA_DIR=./data AGY_BINARY_PATH=/usr/local/bin/agy node src/main.mjs
```

<b>Windows (PowerShell)</b>:
```powershell
$env:UI_PORT="8089"; $env:PROXY_PORT="8091"; $env:AUTH_MODE="password"; $env:AUTH_PASSWORD="your-strong-password"; $env:DATA_DIR="./data"; node src/main.mjs
```

Verify service health after startup:

```bash
curl -s http://127.0.0.1:8089/api/health
```

---

## 📖 Usage & Integration Guide

### 1. Connect Any ACP Host or CLI

<code>antigravity-relay-server</code> imposes zero assumptions about your chat frontend or agent runner. Any process capable of launching <code>agy acp</code> with <code>--cloud_code_endpoint</code> integrates immediately:

- <b>Open-Terminal Integration</b>: Point Open-Terminal at the shared Docker network address (no need to publish port <code>8091</code> publicly):
  ```env
  OPEN_TERMINAL_AGENTS=acp-relay
  OPEN_TERMINAL_ACP_AGENTS={"relay":{"name":"Antigravity","command":"/home/user/.local/bin/agy acp --app-data-dir antigravity-cli-1 --cloud_code_endpoint http://antigravity-relay-server:8091"}}
  ```
- <b>Zed / JetBrains / Custom ACP Harness</b>: Launch the agent binary with the relay endpoint flag:
  ```bash
  agy acp --cloud_code_endpoint http://127.0.0.1:8091
  ```
- <b>Zero Client Restarts</b>: Adding, deleting, updating accounts, or changing per-model routing policies takes effect instantaneously without restarting ACP containers or active editors.

### 2. Adding Google Accounts via Web Console

1. Open <code>http://&lt;host&gt;:8089</code> (or your reverse-proxied domain) and click <b>Add Account</b> to generate a PKCE sign-in link automatically, then authorize in a new browser tab.
2. After Google redirects to <code>https://antigravity.google/oauth-callback?...</code>, copy the callback URL (or raw <code>code</code>) back into the dialog to complete token exchange and live quota probing.

### 3. Model Routing Policies

- <b>Auto Poll Available Accounts</b>: Automatically selects the healthiest eligible account ranked by 5h threshold, weekly reset timing, and 5h reset timing, failing over transparently on exhaustion or rate limits.
- <b>Prefer Tier (<code>Paid Pro</code> / <code>Trial Pro</code> / <code>Free</code> / <code>Ultra</code>)</b>: Restricts routing candidates to a specific tier, with optional fallback to other tiers when exhausted.
- <b>Pin Specific Account</b>: Routes requests for that model exclusively to one named account.

---

## ⚠️ Security, Compliance & Disclaimer

- <b>Official Terms of Service Boundary (Do Not Bridge Unsupported Harnesses)</b>: This project is strictly intended for personal quota monitoring and resilient connection routing with the <b>official, unmodified `agy` CLI (`agy acp`)</b> over supported ACP interfaces. Under the Google Antigravity Terms of Service (Section 6), connecting or repurposing personal OAuth credentials/runtimes into unauthorized third-party harnesses, shims, or raw API relay wrappers (such as <b>`dsh` / DeepSeek Harness</b>, <b>`OpenClaw`</b>, or third-party OpenAI-style proxy bridges), or sharing, pooling, or reselling individual subscriptions across users, is <b>NOT permitted by Google</b>. Unauthorized usage risks upstream `403` enforcement, quota revocation, or suspension/termination of Antigravity / Gemini CLI access. Users assume full responsibility for compliance and any consequences.
- <b>Network Exposure Baseline</b>: Port <code>8091</code> exposes an unauthenticated CloudCode proxy by design; <b>never publish port 8091 to the public Internet</b>—bind it solely to <code>127.0.0.1</code> or an isolated Docker internal network. Bind Web UI port <code>8089</code> to <code>127.0.0.1</code> behind HTTPS with Authentik/Authelia/Caddy (<code>AUTH_MODE=proxy</code>) or a strong <code>AUTH_PASSWORD</code> (<code>AUTH_MODE=password</code>).
- <b>Vault & Local Manifest Hygiene</b>: Runtime artifacts including <code>data/vault.key</code>, the AES-256-GCM encrypted <code>data/relay-state.json</code> (mode <code>0600</code>), and local <code>docker-compose.yml</code> files containing credentials are excluded by <code>.gitignore</code> and must never be committed to any repository.

---

## 📚 Technical Documentation Hub

Explore internal architecture details, ELF64 extraction mechanics, CloudCode quota probing rules, and reference templates:

| Document | Scope | Link |
| :--- | :--- | :--- |
| <b>Architecture Specification (EN)</b> | Directory layout, ACP topology, quota probe matrix, security design, API spec | [docs/ARCHITECTURE.en.md](docs/ARCHITECTURE.en.md) |
| <b>Docker Compose Template</b> | Container image, loopback isolation, auth mode & read-only `agy` mount template | [docker-compose.example.yml](docker-compose.example.yml) |
| <b>Sanitized Config Example</b> | Redacted JSON template covering account tiers, model catalog & routing rules | [relay-config.example.json](relay-config.example.json) |

---

## 🤝 Contributors

- <b>[Toru Olenyeva](https://github.com/ToruOlenyeva)</b>
- <b>[Antigravity Relay](https://github.com/ToruOlenyeva/antigravity-relay)</b> (Sister desktop sidebar plugin for Google Antigravity 2.0)
- <b>[Google Antigravity](https://antigravity.google/)</b>

---

## 📄 License

Open-sourced under the [<b>MIT License</b>](LICENSE).
