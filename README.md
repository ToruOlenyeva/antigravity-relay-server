[English](README.en.md) | [简体中文](README.md)

<div align="center">
  <img src="assets/logo.svg" alt="Antigravity Relay Server Logo" width="72" height="72" />
  <h1>Antigravity Relay Server</h1>
  <p>
    <b>独立轻量级 Docker 多账号算力路由与 CloudCode 协议网关（零外部依赖）</b><br>
    兼容任意 Antigravity ACP 客户端与命令行 · 平等账号池、配额精准探测、周/5 小时双层选路与 429 自动退避重试
  </p>
  <p>
    <a href="https://antigravity.google/"><img src="https://img.shields.io/badge/Antigravity%20CLI-ACP%20Server-4285F4?style=flat-square&logo=google&logoColor=white" alt="Antigravity CLI ACP Server" /></a>
    <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-22%2B-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js 22+" /></a>
    <a href="Dockerfile"><img src="https://img.shields.io/badge/Docker-Alpine%20~20MB-2496ED?style=flat-square&logo=docker&logoColor=white" alt="Docker Alpine" /></a>
    <a href="docs/ARCHITECTURE.md"><img src="https://img.shields.io/badge/Dependencies-Zero-brightgreen?style=flat-square" alt="Zero Dependencies" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-orange?style=flat-square" alt="MIT License" /></a>
    <a href="https://github.com/ToruOlenyeva/antigravity-relay-server/stargazers"><img src="https://img.shields.io/github/stars/ToruOlenyeva/antigravity-relay-server?style=flat-square&logo=github" alt="GitHub Stars" /></a>
  </p>
</div>

> <b>彻底解耦 ACP 终端、多账号管理与算力路由</b>：专为 <b>Google Antigravity CLI（<code>agy</code> / <code>agy acp</code>）</b> 无头服务器、Linux 与 Docker 环境打造的独立账号池与 <code>CloudCode</code> 反向代理网关（桌面客户端侧边栏用户请参阅姐妹项目 <a href="https://github.com/ToruOlenyeva/antigravity-relay">Antigravity Relay</a>）。无需绑定 <code>open-terminal</code> 框架，无需挂载 <code>docker.sock</code>，也不区分主号副号；任何支持 <code>agy acp</code> 的宿主只需传入 <code>--cloud_code_endpoint http://&lt;host&gt;:8091</code> 即可共享统一账号池、行内配额监控、<code>thoughtSignature</code> 自动剥离与无感故障转移。

<div align="center">
  <img src="assets/preview-zh.png" width="840" alt="Antigravity Relay Server Console Preview" />
</div>

---

## ✨ 核心特性

- <b>严格解耦微服务 · 适配任意 ACP 宿主</b>：纯 Node.js 22 ESM 构建，<b>零 npm 第三方依赖</b>，单容器实测内存占用约 <code>20 MiB</code>；不耦合 <code>open-terminal</code>，原生适配 Open-Terminal、Zed、JetBrains、独立终端或任何自定义 ACP 启动器。
- <b>平等账号池 · 零账号透明直通</b>：无「主号 / 副号」或固定槽位 ID 限制，所有账号平等入池并统一以 Google 邮箱展示；当账号池为空时，<code>8091</code> 代理自动退化为透明直通上游，客户端永不中断。
- <b>全等级识别、行内配额环与 403 诊断抽屉</b>：依据原生 <code>loadCodeAssist</code> 与 <code>retrieveUserQuotaSummary</code> 精确区分 <code>Paid Pro</code>、<code>Trial Pro</code>、<code>Free</code>、<code>Ultra</code>、<code>Plus</code> 与 <code>Unknown</code>；支持 <code>proto3</code> 零值配额校验（精确识别 <code>0%</code> 耗尽），折叠行内直接展示周/5 小时双环形进度条、重置倒计时与可用模型，点击红标可跳转受信任 Google 验证域名排查 <code>403</code>。
- <b>周限额 + 5 小时双层智能路由与无感切换</b>：支持按模型粒度配置「自动轮询有余额账号」「等级优先（<code>Paid Pro</code> / <code>Trial Pro</code> / <code>Free</code>）」或「指定固定账号」，并内置目标耗尽自动回退开关与 <code>429</code>/<code>5xx</code>/网络瞬断可中断退避重试。
- <b>协议无损改写与跨号解锁</b>：流式剥离请求体中错配的 <code>thoughtSignature</code> 防止跨账号切换报错，动态重写私有伴生项目上下文，并合池修补 <code>fetchAvailableModels</code> 解锁单一账号配额见底时的模型可选列表。
- <b>零源码硬编码 OAuth 提取与 AES-256-GCM 密库</b>：只读挂载宿主机 <code>agy</code> 二进制（<code>:ro</code>）即可通过 ELF64 <code>.rodata</code> + <code>.text</code> RIP 相对寻址自动提取消费级 OAuth 客户端凭证（亦支持环境变量覆盖），所有令牌以自动生成的 32 字节随机数配合 <b>AES-256-GCM</b> 加密持久化。
- <b>双认证模式免外露部署</b>：支持 <code>AUTH_MODE=proxy</code>（信任 Authentik / Authelia / Caddy Passkey 前置门禁，零多余密码框）与 <code>AUTH_MODE=password</code>（内置 HMAC-SHA256 <code>HttpOnly</code> 会话 Cookie 校验），管理端与代理端双端口分离（<code>8089</code> / <code>8091</code>）。

---

## 🔄 核心工作流与解耦拓扑

```mermaid
flowchart TD
    subgraph Hosts["任意支持 ACP 的宿主端（彼此完全独立）"]
        H1["Open-Terminal 容器"]
        H2["Zed / JetBrains / IDE"]
        H3["Linux CLI (agy acp)"]
    end

    H1 -- "--cloud_code_endpoint http://antigravity-relay-server:8091" --> P
    H2 -- "--cloud_code_endpoint http://127.0.0.1:8091" --> P
    H3 -- "--cloud_code_endpoint http://relay-host:8091" --> P

    subgraph Relay["Antigravity Relay Server 容器 (零 docker.sock)"]
        P["8091 CloudCode 协议路由代理"]
        W["8089 双语 Web 控制台 (proxy / password 鉴权)"]
        V["AES-256-GCM 加密令牌库 + ELF64 只读 OAuth 提取"]
        P <--> V
        W <--> V
    end

    P -- "池空透明直通 / 池非空按模型选号 + 剥离签名 + 429 重试" --> UP["Google CloudCode / OAuth2 上游"]
```

---

## 🚀 快速部署

### 方式一：Docker Compose 部署（推荐）

复制示例编排文件，按需选择鉴权模式并只读挂载 <code>agy</code> 二进制：

```bash
git clone https://github.com/ToruOlenyeva/antigravity-relay-server.git
cd antigravity-relay-server
cp docker-compose.example.yml docker-compose.yml
docker compose up -d --build
```

参考 <code>docker-compose.example.yml</code> 配置说明：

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
      AUTH_MODE: proxy                  # proxy（前置反代网关鉴权）或 password（内置密码登录）
      # AUTH_PASSWORD: "change-me"     # AUTH_MODE=password 时必填
      AGY_BINARY_PATH: /opt/agy         # 或改用 OAUTH_CLIENT_ID / OAUTH_CLIENT_SECRET 环境变量
    ports:
      - "127.0.0.1:8089:8089"           # 建议仅绑定回环，由 Caddy/Nginx+Authentik 统一反代暴露
      - "127.0.0.1:8091:8091"           # 仅绑定本机回环，供宿主机 CLI 或 host 网络容器直连（严禁改为 0.0.0.0）
    volumes:
      - ./data:/data                    # 存放 AES-256-GCM 加密账户库与 自动生成的 vault.key
      - /path/to/agy:/opt/agy:ro        # 只读挂载官方 CLI 二进制用于提取 OAuth 客户端参数
    networks:
      - relay-net
```

### 方式二：宿主机纯 Node.js 直接运行（零依赖）

需 Node.js <code>&gt;= 22</code>，无需安装任何第三方包：

<b>macOS / Linux (Bash)</b>:
```bash
UI_PORT=8089 PROXY_PORT=8091 AUTH_MODE=password AUTH_PASSWORD="your-strong-password" \
  DATA_DIR=./data AGY_BINARY_PATH=/usr/local/bin/agy node src/main.mjs
```

<b>Windows (PowerShell)</b>:
```powershell
$env:UI_PORT="8089"; $env:PROXY_PORT="8091"; $env:AUTH_MODE="password"; $env:AUTH_PASSWORD="your-strong-password"; $env:DATA_DIR="./data"; node src/main.mjs
```

部署后验证服务健康状态：

```bash
curl -s http://127.0.0.1:8089/api/health
```

---

## 📖 使用与集成指南

### 1. 接入任意 ACP 宿主或独立命令行

<code>antigravity-relay-server</code> 不关心调用方使用何种 UI 框架，只要底层客户端基于官方 <code>agy</code> 启动并支持 <code>--cloud_code_endpoint</code> 参数即可直接接入：

- <b>Open-Terminal 容器接入</b>：在 <code>open-terminal</code> 环境变量中加入同一 Docker 网络的内部地址（无需暴露 <code>8091</code> 到公网）：
  ```env
  OPEN_TERMINAL_AGENTS=acp-relay
  OPEN_TERMINAL_ACP_AGENTS={"relay":{"name":"Antigravity","command":"/home/user/.local/bin/agy acp --app-data-dir antigravity-cli-1 --cloud_code_endpoint http://antigravity-relay-server:8091"}}
  ```
- <b>Zed / JetBrains / 其他 ACP 宿主</b>：将对应 Agent 启动命令改为：
  ```bash
  agy acp --cloud_code_endpoint http://127.0.0.1:8091
  ```
- <b>零号与重登免重启提示</b>：在 Web 控制台新增、重登或调整模型路由策略后，所有接入中的 ACP 会话<b>无需重启容器或客户端</b>即可立即生效。

### 2. Web 控制台添加 Google 账号

1. 打开 <code>http://&lt;host&gt;:8089</code>（或绑定的反向代理域名），点击右上角「+ 添加账号」自动生成 Google 登录链接，并在新标签页授权。
2. 浏览器跳转到官方回调地址 <code>https://antigravity.google/oauth-callback?...</code> 后，复制地址栏完整 URL 或 <code>code</code> 粘贴回弹窗提交即可完成加密入库与配额探测。

### 3. 算力路由策略说明

- <b>自动轮询有余额账号</b>：按各账号 5 小时余量阈值、周限额重置最晚时间及 5 小时重置时间自动挑选最优可用节点，耗尽或遇限流自动平滑接管。
- <b>等级优先（<code>Paid Pro</code> / <code>Trial Pro</code> / <code>Free</code> / <code>Ultra</code>）</b>：按指定会员等级池过滤可用账号；开启「目标耗尽自动回退其他可用账号」后，指定等级耗尽时自动降级兜底。
- <b>指定固定账号</b>：将某模型固定路由到特定账号。

---

## ⚠️ 安全、合规边界与免责声明

- <b>官方服务条款边界（严禁接入非授权套壳工具）</b>：本项目仅面向<b>官方原版未修改的 `agy` CLI（`agy acp`）</b>提供个人私有配额监测与多账号容灾连接管理。依据 Google Antigravity 服务条款（Section 6），将个人 OAuth 凭据或运行态接入不被官方允许的第三方 Harness、套壳适配器或原始 API 转发桥接（例如 <b>`dsh`（DeepSeek Harness）</b>、<b>`OpenClaw`</b> 及各类第三方中转反代工具），或将个人订阅配额用于多人共享、拼车及商业转售，均属于<b>违规行为</b>；强行接入极易触发上游 `403` 风控校验、额度回收乃至 <b>Antigravity / Gemini CLI 使用权限暂停或永久封禁</b>。请严格在官方许可边界内自用，相关风险与后果由使用者自行承担。
- <b>端口隔离与公网防护</b>：<code>8091</code> 代理端口未设前置鉴权，<b>严禁映射至公网</b>，仅允许绑定 <code>127.0.0.1</code> 或 Docker 私有内网；<code>8089</code> 管理面板建议配合 Caddy / Nginx + Authentik Passkey 网关（<code>AUTH_MODE=proxy</code>）或设置高强度 <code>AUTH_PASSWORD</code>（<code>AUTH_MODE=password</code>）经 HTTPS 暴露。
- <b>密库与本地编排文件保护</b>：容器运行时生成的 <code>data/vault.key</code> 与 AES-256-GCM 密库 <code>data/relay-state.json</code>（权限 <code>0600</code>），以及包含密码的本地 <code>docker-compose.yml</code> 均已被 <code>.gitignore</code> 拦截，切勿手动解除隔离或上传至任何公开仓库。

---

## 📚 官方技术文档中心

想深入了解 ELF64 OAuth 动态提取、CloudCode 配额探针与 AES-256-GCM 密库细节，请查阅完整技术架构文档与配置模板：

| 文档名称 | 内容覆盖 | 链接 |
| :--- | :--- | :--- |
| <b>系统架构与协议设计（中文）</b> | 目录结构、ACP 拓扑、配额探针、安全密码学设计、环境变量与 API 规范 | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| <b>Docker Compose 示例模板</b> | 镜像地址、端口回环隔离、Auth 模式与 `agy` 只读挂载模板 | [docker-compose.example.yml](docker-compose.example.yml) |
| <b>脱敏配置文件示例</b> | 多等级账号配额缓存、模型目录与算力路由策略脱敏 JSON 模板 | [relay-config.example.json](relay-config.example.json) |

---

## 🤝 贡献与共创团队

- <b>[Toru Olenyeva](https://github.com/ToruOlenyeva)</b>
- <b>[Antigravity Relay](https://github.com/ToruOlenyeva/antigravity-relay)</b>（Google Antigravity 2.0 桌面端原生侧边栏姐妹项目）
- <b>[Google Antigravity](https://antigravity.google/)</b>

---

## 📄 开源协议

本项目基于 [<b>MIT License</b>](LICENSE) 开源。
