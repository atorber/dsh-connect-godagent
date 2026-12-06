# @dsh-pro/dsh-connect-godagent

- npm 包名：`@dsh-pro/dsh-connect-godagent`（自 0.2.2 起；旧包名 `dsh-connect-godagent` 停更于 0.2.0）。
- 插件在 DSH 中的条目 id 仍是 `dsh-connect-godagent`，已有配置无需迁移。

把 [God Agent / gptgod](https://gptgod.online) 的聊天模型接入 DSH——**可完全脱离 God Agent 桌面端独立运行（跨 macOS / Linux / Windows）**，也支持在未独立登录时自动复用本机 God Agent 桌面端登录态。

参考 [dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy) 的实现思路（pi-ai Provider + PiAiAdapter 装配范式）。

## 工作原理

1. **4 级鉴权回退链（全部直接对接 `https://gptgod.online/api`）**：
   - **独立登录态**（`~/.dsh/godagent-connect/state.json`，`0600`）：
     - **扫码 / 网页短码一键授权**：插件本地调 `POST /api/user/qr-auth/create` 并用纯 JS 零依赖编码器生成内联 SVG 二维码与 8 位短码（`https://gptgod.online/qr?c=...`），批准后自动换取会话 Cookie 与独立的 `refresh_token`，**绝不写系统钥匙串**；
     - **邮箱 + 密码登录**：密码在本地计算无盐小写 MD5 后调 `POST /api/user/login` 登录，并签发独立 `refresh_token` 自动续期。
   - **本机 God Agent 桌面端自动回退**（仅未独立登录时触发）：
     - 自动读取 `~/Library/Caches/com.xiangsx.godagent/.cookies` 与 macOS Keychain（`com.xiangsx.godagent`）中的 `refresh_token`（单次轮换并立刻写回 Keychain，避免影响桌面端冷启动）。
   - **纯 API Key 模式**：未登录账号时，也可直接在插件设置填写 `sk-…` API Key 运行（使用 `default` 分组）。
2. **运行时分组令牌（`gat-`）**：
   - 在会话登录模式下（独立登录或本机回退），插件按启用分组调用 `POST /api/user/device/token` 签发 12 小时有效的 `gat-` 设备运行时令牌（提前 1 小时自动续期、退出时自动吊销），不再在 gptgod 控制台堆积大量永久 `sk-` Key；若上游未开放设备令牌接口则回退为 `/api/user/api/create`。
3. **模型目录与能力元数据（无需桌面端本地文件）**：
   - 模型清单来自 `GET https://api.gptgod.online/v1/models`（按分组 Bearer 令牌鉴权）；
   - 分组清单与能力参数（`context_window` / `max_output_tokens` / `reasoning` / `vision` / `func` / 费率）直接取自公开接口 `GET https://gptgod.online/api/god-agent/groups?caps=1` 与账户接口 `GET https://gptgod.online/api/god-agent/info?caps=1`，不再强依赖桌面端 `cap-cache.json`。

## 分组（多倍率）

gptgod 的模型按**分组**计费（倍率 0.01×–5× 不等），分组由请求携带的令牌（`gat-` / `sk-`）绑定。插件为每个启用分组自动签发对应分组令牌并注册为独立 provider：

| provider id | 说明 |
| --- | --- |
| `godagent` | default 分组（1×，账户级模型目录） |
| `godagent:<分组code>` | 其他分组，如 `godagent:cc-cheap`（0.4×）、`godagent:codex`（0.3×） |

- 分组清单来自公开接口 `GET /api/god-agent/groups?caps=1`（缓存 6h），
  含 `name/multiplier/models/pricing/caps`；倍率会显示在 provider 名称上。
- **非 default 分组的 `models` 清单即权威**（`/v1/models` 只反映 default 组的面），
  分组专属模型（如 codex 组的 `gpt-6-sol`）直接从清单注册。
- `defaultGroup` 开关控制是否挂载默认分组（1×，默认开启，可在设置页取消勾选）；
  `enabledGroups` 控制额外启用哪些具名分组；两者都不选时模型目录为空。
  `enabledModelIds` 白名单跨分组按裸模型 id 生效。

## 费率展示

模型选择器的行文案（模型显示名）直接带费率后缀，格式按 gptgod 的
`billing_type` 区分：

| 计费类型 | 显示 | 说明 |
| --- | --- | --- |
| `official` | `deepseek-v4.1-flash · ¥3/¥12` | 接口 `input_price`/`output_price` 原样展示：**人民币元 / 百万 token**（输入/输出）；cost 字段同步用原值 |
| `times` | `Doubao-1.5-lite-32k · 20积分/次` | 按次计费（`price_unit==="second"` 时显示 `积分/秒`） |
| `token` | `gemini-2.5-pro-preview-06-05 · 0.1积分/tok` | 按 token 计费（`output_price>0` 时显示输入/输出两值） |
| `characters` | `· 按字符` | 按字符计费 |

价格全部取自公开接口 `GET /api/god-agent/groups?caps=1` 返回的
`pricing` + `multiplier`；分组倍率另显示在 provider 名称上
（如 `God Agent (gptgod) · 国产模型 (0.6×)`）。
provider 目录按倍率升序注册，搜索同名模型时回车直选最便宜分组。

**关于计价展示**：插件**不做任何换算**——展示价严格取接口返回原值，
不乘分组倍率、不乘账号倍率（`pricing_config.price_multiplier`）、不做积分↔元折算。
实际扣费以 gptgod 账户侧结算为准（分组与账号倍率只在结算侧生效），
折算系数（如积分↔元）平台未公开、插件不猜。

## 设置项

**GUI 设置页**：设置 → God Agent（参考 WorkBuddy 的 `settings.section` 范式注册）。
顶部提供**账号与登录状态**面板（展示当前鉴权模式、邮箱、剩余积分与已挂载模型数），支持**扫码 / 网页短码一键授权**、**邮箱密码登录**、**退出登录**与**一键刷新目录**；下方表单支持配置分组勾选、模型白名单、可选 `sk-` API Key 与刷新周期，保存后自动触发目录重建。

**volatile 生效机制**：全部字段都标 schemastery `.volatile()`——DSH 设置页
（`dsh-settings` 的 `volatileForm`）只展示带 `meta.volatile` 标记的字段。保存后会立即调用插件路由 `/plugins/dsh-connect-godagent/catalog/refresh` 重建目录，同时宿主侧保留 60s 配置指纹巡检兜底。

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 启用 God Agent (gptgod) 模型接入 |
| `apiKey` | `''` | 可选 `sk-…` API Key（用于纯 API Key 免登录模式或覆盖 default 分组） |
| `defaultGroup` | `true` | 是否挂载默认分组（1×）；可取消勾选 |
| `enabledGroups` | `[]` | 额外启用的具名分组 code（不含 default），如 `cc-cheap`/`codex`/`aws-vip` |
| `enabledModelIds` | `[]` | 只启用这些模型 id（留空 = 全部聊天模型） |
| `refreshMinutes` | `30` | 模型目录刷新周期（分钟） |

## 注意

- 模型调用直接走 `https://api.gptgod.online/v1`（openai-completions），
  计费落在你的 gptgod 账户积分上。
- 插件独立登录态（`state.auth`）保存在 `~/.dsh/godagent-connect/state.json`（`0600`），与本机 God Agent 桌面端相互隔离；仅在未独立登录且回退使用桌面端凭据时才会更新 Keychain。

## 在 DSH 中安装（一句话）

**一键安装脚本（推荐）**——自动完成依赖安装、bundles 注册与 patch 挂载，幂等可重复执行：

```bash
# 国内网络优先（raw.githubusercontent.com 常被阻断，gcore CDN 实测可用）：
curl -fsSL https://gcore.jsdelivr.net/gh/atorber/dsh-connect-godagent@main/install.sh | bash
# 或 GitHub 源：
curl -fsSL https://raw.githubusercontent.com/atorber/dsh-connect-godagent/main/install.sh | bash
```

也可以对 DSH 助手说这一句，让它代劳：

> 安装 dsh-connect-godagent 插件，仓库地址 https://github.com/atorber/dsh-connect-godagent

- 默认装到 `web` profile；其它 profile 在后面加参数：`… | bash -s -- <profile名>`
- 完成后**重启 DSH**（`dsh web`）生效；GUI「设置 → God Agent」出现配置卡片

### 手动安装

**方法一：包依赖（npm 包或 git 仓库）**

```bash
cd $DSH_HOME/profiles/web
# npm 包：
dsh plugin --profile web add @dsh-pro/dsh-connect-godagent
# 或 git 仓库：
dsh plugin --profile web add "git+https://github.com/atorber/dsh-connect-godagent.git"
```

装完依赖后，还需要在 profile 的 `package.json` 的 `dsh.profile.bundles` 中加入
`@dsh-pro/dsh-connect-godagent`，并在 `cordis.patch.yml` 中挂载条目
（`id: dsh-connect-godagent`、`name: @dsh-pro/dsh-connect-godagent`）。
这两步一键脚本会自动完成。

> **务必写全 `git+https://` 前缀**。写成 `github:atorber/dsh-connect-godagent`
> 短格式时 pnpm 会解析成 `git+ssh://git@github.com/...`，未配置 SSH key 的机器
> 会报 `Permission denied (publickey)`。

### 方法二：clone + link:（本地开发推荐，源码改动即时生效）

```bash
git clone https://github.com/atorber/dsh-connect-godagent.git /path/to/dsh-connect-godagent

# profile: $DSH_HOME/profiles/web/package.json
"@dsh-pro/dsh-connect-godagent": "link:/path/to/dsh-connect-godagent"
# dsh.profile.bundles 追加 "@dsh-pro/dsh-connect-godagent"
# cordis.patch.yml 追加 `- id: dsh-connect-godagent / name: @dsh-pro/dsh-connect-godagent`
# 重启 DSH
```

## 本地开发与测试

- 单测：`node test-auth.mjs && node test-client.mjs`
- 端到端冒烟测试：`node test-e2e.mjs [providerId] [modelId] [reasoningEffort]`
- **依赖策略：零自带副本**。`package.json` 不声明任何 DSH 公共包为 `dependencies`，只保留 `peerDependencies` 声明运行时契约；本地 `node_modules/` 里这些包是指向宿主 DSH 自带副本的 symlink，避免版本漂移冲突。
