[English](ARCHITECTURE.en.md) | [简体中文](ARCHITECTURE.md)

# Antigravity Relay Server 架构设计文档

本文档阐述 `Antigravity Relay Server` 的解耦微服务架构、平等账号池设计、配额探针与周/5 小时双层路由引擎、`thoughtSignature` 无损剥离、ELF64 只读 OAuth 客户端提取、AES-256-GCM 静态加密与 HTTP/代理接口规范。

## 1. 解耦微服务架构与拓扑设计

`antigravity-relay-server` 专为 <b>Google Antigravity CLI（`agy` / `agy acp`）</b> 及所有兼容 ACP 协议的宿主环境打造，采用纯 Node.js 22 ESM 构建，零外部 npm 依赖，与 `open-terminal` 及任何具体 ACP Web 框架物理隔离，亦无需挂载 `/var/run/docker.sock`：

- <b>控制面（`UI_PORT=8089`）</b>：提供静态双语管理界面（`web/`）与 REST 管理 API（`src/api.mjs`），负责 Google OAuth 2.0 + PKCE 绑定、配额探测、账号刷新/删除及模型路由持久化。
- <b>数据面（`PROXY_PORT=8091`）</b>：提供透明 HTTP CloudCode 反向代理（`src/cloudcode-proxy.mjs`），接收任意通过 `--cloud_code_endpoint http://<host>:8091` 启动的 `agy acp` 进程流量，按模型策略实时改写上游 `Authorization: Bearer <token>` 与伴生项目上下文后转发至 `https://daily-cloudcode-pa.googleapis.com`。

### 1.1 工程目录结构

```
antigravity-relay-server/
├── .github/workflows/
│   └── docker-publish.yml       # Docker 镜像构建工作流
├── assets/
│   ├── logo.svg                 # 扁平化纯矢量图标
│   ├── preview-en.png           # 英文控制台脱敏预览图
│   └── preview-zh.png           # 中文控制台脱敏预览图
├── docs/
│   ├── ARCHITECTURE.en.md       # 英文架构设计文档
│   └── ARCHITECTURE.md          # 中文架构设计文档
├── src/
│   ├── api.mjs                  # Web 管理端与 REST API 服务 (8089)
│   ├── auth-guard.mjs           # 双模式认证门禁 (proxy / password + HMAC Cookie)
│   ├── cloudcode-proxy.mjs      # CloudCode 协议路由代理 (8091)
│   ├── config.mjs               # 环境变量与默认值加载器
│   ├── main.mjs                 # 主进程引导入口与优雅关停
│   ├── oauth-elf.mjs            # ELF64 动态 OAuth 客户端提取与 PKCE/令牌刷新
│   ├── quota-probe.mjs          # loadCodeAssist / retrieveUserQuotaSummary 探针矩阵
│   ├── router.mjs               # 双层重置时间选路、签名剥离与模型池修补
│   └── vault.mjs                # AES-256-GCM 密库持久化与原子落盘
├── web/
│   ├── app.js                   # 纯原生前端状态同步与渲染引擎
│   ├── i18n.js                  # 中英双语字典
│   ├── index.html               # 无边框卡片控制台入口
│   └── styles.css               # 浅色/深色主题与 CSS Grid 动画样式
├── docker-compose.example.yml   # Docker Compose 示例配置
├── Dockerfile                   # node:22-alpine 极简镜像定义
├── LICENSE                      # MIT 开源许可
├── package.json                 # Node.js 22+ 原生工程清单（零第三方依赖）
├── README.en.md                 # 英文说明文档
├── README.md                    # 中文说明文档
└── relay-config.example.json    # 脱敏配置文件示例
```

```
+-----------------------------------------------------------------------+
|                任意 ACP 宿主 / 命令行（彼此完全解耦）                  |
|   [Open-Terminal]      [Zed / JetBrains]      [Linux CLI / SSH]       |
|         |                      |                      |               |
+---------|----------------------|----------------------|---------------+
          | --cloud_code_endpoint http://<relay>:8091   |
          v                                             |
+-----------------------------------------------------------------------+
|         Antigravity Relay Server Container (Zero docker.sock)         |
|  +-----------------------------------------------------------------+  |
|  | 数据面 CloudCode Proxy (:8091)                                  |  |
|  | - 0 账号状态：透明直通 https://daily-cloudcode-pa.googleapis.com |  |
|  | - 非空状态：按模型策略选号、重写 Bearer + 私有伴生 project ID    |  |
|  | - 流式剥离请求体 thoughtSignature + 429/5xx 可中断指数退避重试    |  |
|  | - 池内合并修补 fetchAvailableModels（单号 0% 配额时仍可选模型）  |  |
|  +-----------------------------------------------------------------+  |
|  +-----------------------------------------------------------------+  |
|  | 控制面 Web Console & API (:8089) + AES-256-GCM Encrypted Vault  |  |
|  | - proxy（前置 Authentik/Caddy）或 password（HMAC HttpOnly）     |  |
|  | - ELF64 .rodata/.text RIP 相对寻址只读提取官方 OAuth 客户端参数  |  |
|  +-----------------------------------------------------------------+  |
+-----------------------------------------------------------------------+
```

## 2. 配额探针矩阵、双层路由与协议无损改写

### 2.1 等级判定与原生配额解析（`src/quota-probe.mjs`）

1. <b>全等级精确识别</b>：依次请求 `loadCodeAssist` 与 `retrieveUserQuotaSummary`，结合订阅级别与商业化标头区分 `Paid Pro`、`Trial Pro`（`pro_lite` / 受限标志）、`Free`、`Ultra`、`Plus` 与未确认 `Unknown`。
2. <b>Go `proto3` 零值省略还原</b>：Upstream 序列化响应时，当某模型配额彻底耗尽，`remainingFraction` 字段会被 Go `proto3` 省略。若桶存在有效 `resetTime` 但缺省 `remainingFraction`，探针显式归零为 `0%`，杜绝将耗尽账户误判为 `100%`。
3. <b>结构化错误与可信验证白名单</b>：遇到 `403 VALIDATION_REQUIRED` 等异常时抽提报错摘要写入 `lastProbeError`；任何从异常体抽取出的 `validationUrl` 仅在属于受信任 Google 官方域（`accounts.google.com`、`myaccount.google.com`、`support.google.com`、`one.google.com`、`payments.google.com`、`families.google.com`）时才渲染一键跳转按钮。

### 2.2 平等账号池与周/5 小时双层路由（`src/router.mjs`）

- <b>彻底移除主号/副号设定</b>：所有账号均作为平等节点加入池中；删至 0 个账号时容器稳态运行，代理层触发 `passthrough` 直通分支，保证客户端原生可用。
- <b>每模型独立路由策略</b>：
  - `auto_poll`：按 5 小时余量阈值、周限额重置最晚时间与 5 小时重置最近时间从健康候选池自动挑选最优节点，耗尽/限流后自动平滑切换。
  - `tier:<key>`：锁定指定等级账号池，按配额余量与重置窗口选路；开启 `tierFallbackToAny` 时自动跨等级兜底。
  - `account:<id>`：固定绑定至指定账号。
- <b>无损改写</b>：推理前递归清洗 JSON 中的 `thoughtSignature` 字段消除跨账号签名校验 400 错误；代理在发送真实响应时监听 `res.on("close")` 感知客户端取消，避免半关闭 `req` 误中断，并在模型列表请求时合并健康池可用模型清单。

## 3. 安全密码学与零硬编码提取机制

### 3.1 ELF64 `.rodata` + `.text` RIP 相对寻址动态提取（`src/oauth-elf.mjs`）

Linux Go 编译的 `agy` 二进制将不同长度字符串分散放入 `.rodata` 字符串池（例如 `apps.googleusercontent.com` 与 35 字节密钥在文件中的偏移间隔可达 800 KB 以上），单靠邻近字节窗口无法可靠配对。`src/oauth-elf.mjs` 通过纯字节解析实现高精度无依赖提取：

1. 读取 `AGY_BINARY_PATH` 指向的 `agy` 二进制（推荐按目录 `:ro` 只读挂载 `/path/to/.local/bin:/opt/agy-bin:ro` 并设为 `/opt/agy-bin/agy`，避免宿主 `agy update` 替换文件换 inode 导致容器停留旧版）的 ELF64 段表头，定位 `.rodata` 与 `.text` 的虚拟基址 `vaddr`、文件偏移 `offset` 与长度 `size`。
2. 流式分片扫描 `.rodata`，分别索引全部消费级 Client ID 候选地址 `idByAddr` 与 35 字节密钥候选地址 `secByAddr`。
3. 流式扫描 `.text` 机器码中的 x86-64 RIP 相对寻址 `LEA` 指令（REX 前缀 `0x48` / `0x4C` + `0x8D` + `ModR/M` `[rip + disp32]`），计算目标虚拟地址 `target = text.vaddr + pc + 7 + disp32`。
4. 在指令距离 `<= 256` 字节窗口内配对同时被同一初始化逻辑加载的 Client ID 与 Secret；若非 x86-64 ELF 环境，亦可通过 `OAUTH_CLIENT_ID` 与 `OAUTH_CLIENT_SECRET` 环境变量直接注入。

### 3.2 静态密库加密与双模式访问门禁（`src/vault.mjs` / `src/auth-guard.mjs`）

- <b>AES-256-GCM 静态加密与原子写盘</b>：首次启动使用 CSPRNG 生成 32 字节密钥写入 `vault.key`（权限 `0600`），所有 OAuth `refresh_token` 均在独立随机 12 字节 IV 下通过 `aes-256-gcm` 认证加密存储于 `relay-state.json`（先写临时文件再 `rename` 原子替换）。
- <b>双认证模式</b>：
  - `AUTH_MODE=proxy`：适用于前置 Authentik / Authelia / Caddy `forward_auth` 部署，服务端直通受保护网络内请求并隐藏内部登录窗。
  - `AUTH_MODE=password`：强制对所有 `/api/`（除 `/api/health` 与 `/api/auth/`）校验经 HMAC-SHA256 签名的 `HttpOnly` 会话 Cookie，密码比对采用 `crypto.timingSafeEqual` 防计时侧信道。

## 4. 环境配置参数、API 规范与宿主集成示例

### 4.1 核心环境变量

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `UI_PORT` | `8089` | Web 管理控制台与 REST API 监听端口 |
| `PROXY_PORT` | `8091` | CloudCode 透明协议代理监听端口 |
| `DATA_DIR` | `/data` | `vault.key` 与 `relay-state.json` 存储目录 |
| `AUTH_MODE` | `password` | 认证模式：`proxy`（前置网关鉴权）或 `password`（内置密码） |
| `AUTH_PASSWORD` | 空 | 当 `AUTH_MODE=password` 时推荐显式设置；若留空则在每次启动时通过 CSPRNG 自动生成临时随机密码并打印至启动日志 |
| `AGY_BINARY_PATH` | `/opt/agy` | 只读挂载的 `agy` 二进制路径（Docker 推荐目录挂载并设为 `/opt/agy-bin/agy` 以支持宿主更新免重启） |
| `OAUTH_CLIENT_ID` | 空 | 可选显式覆盖 OAuth Client ID |
| `OAUTH_CLIENT_SECRET` | 空 | 可选显式覆盖 OAuth Client Secret |
| `UPSTREAM_HOST` | `daily-cloudcode-pa.googleapis.com` | 默认个人号 CloudCode 上游域名 |
| `PROBE_CONCURRENCY` | `2` | 后台配额并发探测上限 |

### 4.2 控制面 HTTP REST API

| 方法与路径 | 鉴权 | 作用说明 |
| :--- | :--- | :--- |
| `GET /api/health` | 公开 | 返回存活状态、`authMode`、`oauthReady` 与代理计数统计 |
| `GET /api/status` | 需鉴权 | 读取脱敏账号池、配额桶、模型目录与路由配置；支持 `?force=1` 强制探测 |
| `POST /api/oauth/start` | 需鉴权 | 创建 PKCE 会话并返回 Google 授权链接 |
| `POST /api/oauth/submit` | 需鉴权 | 提交回调 URL 或 `code` 完成换票并写入 AES-256-GCM 密库 |
| `POST /api/accounts/import` | 需鉴权 | 导入已有 `antigravity-oauth-token` JSON（适配存量迁移） |
| `POST /api/accounts/delete` | 需鉴权 | 删除账号（删至 0 个后代理切换透明直通） |
| `POST /api/routing` | 需鉴权 | 更新全局兜底/重试开关或按模型设置选路策略 |
