/**
 * dsh-connect-godagent
 *
 * 把 gptgod.online 模型接入 DSH（支持完全脱离 God Agent 桌面端独立运行）：
 *   1) 插件独立登录（网页短码/扫码一键授权 + 邮箱密码登录），凭据持久化在 ~/.dsh/godagent-connect/state.json；
 *   2) 未独立登录时自动回退读取本机 God Agent 桌面端凭据（.cookies + macOS Keychain 轮换）；
 *   3) 支持仅填写 sk- API Key 免登录运行；
 *   4) 模型能力与费率来自公开接口 GET /api/god-agent/groups?caps=1 与 /api/god-agent/info?caps=1，
 *      不强依赖桌面端 cap-cache.json；会话模式下使用 POST /api/user/device/token 签发按分组隔离的
 *      gat- 运行时临时令牌并自动续期。
 */
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai';
import { resolveImageAttachmentAccess, resolveRetryPolicy } from '@deepseek-ai/dsh-llm';
import { createProvider } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import z from '@deepseek-ai/schemastery';
import {
  OPENAI_BASE,
  PLUGIN_ID,
  ROUTES,
  buildModelCatalogMeta,
  createQrLoginManager,
  createRuntimeTokenManager,
  ensureApiKey as coreEnsureApiKey,
  isChatModel,
  keychainReadToken,
  loadCapIndex,
  loadGroups as coreLoadGroups,
  loadState,
  loginWithPassword,
  logoutStandalone,
  readAppCookieHeader,
  resolveAuthContext,
  saveState,
} from './auth-core.js';

const PROVIDER = 'godagent';
const DISPLAY_NAME = 'God Agent (gptgod)';

//#region 兼容导出（保留旧版导出签名）

export async function ensureSession(state) {
  const ctx = await resolveAuthContext(state);
  return {
    cookieHeader: ctx.cookieHeader,
    email: ctx.user?.email,
    authMode: ctx.authMode,
  };
}

export async function ensureApiKey(state, cookieHeader, config, groupCode = 'default') {
  return coreEnsureApiKey(state, cookieHeader, config, groupCode);
}

/** 拉分组清单；options.force=true 时绕过 auth-core 的 6h 缓存强制重拉。 */
export async function loadGroups(state, options) {
  return coreLoadGroups(state, options);
}

//#endregion

//#region 模型目录

/** openai-completions 的推理档位 → wire 值。 */
const OPENAI_REASONING_EFFORTS = { low: 'low', medium: 'medium', high: 'high' };
const THINKING_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
/** 订阅额度无单价可查，一律报 0（workbuddy 同款约定）。 */
const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_TOKENS = 8_192;

/** 无探测数据时按 id 猜 reasoning：claude/gpt-5+/o系列/thinking 后缀等惯例。 */
const REASONING_HINT_RE = /(thinking|reasoning|^o[1-9]|gpt-[5-9]|claude-(opus|sonnet|haiku|fable)|gemini-[23]|deepseek-r|qwen3|kimi-[st]|glm-4\.[5-9]|minimax-m)/i;

/**
 * 模型费率 → 展示后缀 + pi-ai cost。
 * 展示严格按接口返回原样：official 为人民币（元/百万 token），times/token/characters 为积分（次/秒/tok/字符）。
 * 插件不做任何换算——不乘分组倍率、不乘账户倍率、不做积分↔元折算；实际扣费以 gptgod 账户侧结算为准。
 */
function priceInfo(id, group) {
  const p = group?.pricing?.[id];
  if (!p) return {};
  const fmt = (n) => (Number.isFinite(n) ? String(Math.round(n * 100) / 100) : '?');
  if (p.billing_type === 'official') {
    const input = Number(p.input_price);
    const output = Number(p.output_price);
    return {
      suffix: ` · ¥${fmt(input)}/¥${fmt(output)}`,
      ...(Number.isFinite(input) && Number.isFinite(output)
        ? { cost: { input, output, cacheRead: 0, cacheWrite: 0 } }
        : {}),
    };
  }
  if (p.billing_type === 'times') {
    const unit = p.price_unit === 'second' ? '积分/秒' : '积分/次';
    return { suffix: ` · ${fmt(Number(p.input_price))}${unit}` };
  }
  if (p.billing_type === 'token') {
    const output = Number(p.output_price);
    return { suffix: ` · ${fmt(Number(p.input_price))}${output > 0 ? `/${fmt(output)}` : ''}积分/tok` };
  }
  if (p.billing_type === 'characters') return { suffix: ' · 按字符' };
  return {};
}

/** 单个模型 → pi-ai Model 描述符（workbuddy toPiModel 同款形状）。 */
function toPiModel(id, cap, providerId = PROVIDER, group) {
  const reasoning = typeof cap.reasoning === 'boolean' ? cap.reasoning : REASONING_HINT_RE.test(id);
  const thinkingLevelMap = reasoning
    ? Object.fromEntries(THINKING_LEVELS.map((level) => [level, level in OPENAI_REASONING_EFFORTS ? level : null]))
    : undefined;
  const { suffix, cost } = priceInfo(id, group);
  return {
    id,
    name: `${id}${suffix}`,
    api: 'openai-completions',
    provider: providerId,
    baseUrl: OPENAI_BASE,
    input: cap.vision ? ['text', 'image'] : ['text'],
    ...(cost ? { cost } : { cost: NO_COST }),
    contextWindow: cap.contextWindow || DEFAULT_CONTEXT_WINDOW,
    maxTokens: cap.maxOutputTokens || DEFAULT_MAX_TOKENS,
    reasoning,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    compat: { supportsReasoningEffort: reasoning },
  };
}

/** 该模型的 openai 格式可用（无探测数据时保守放行）。 */
function openaiFormatUsable(cap) {
  if (!cap || Object.keys(cap).length === 0) return true;
  if (cap.formats && !cap.formats.includes('openai')) return false;
  if (cap.openaiStatus === 'error' || cap.openaiStatus === 'failed') return false;
  return true;
}

/** 把模型清单 + 聚合能力 + 用户选择，折成 pi-ai 模型档案。 */
function buildModelProfiles(rawIds, catalogMeta, config, group, providerId, { ignoreGroupSelection = false } = {}) {
  const wanted = (liveValue(config.enabledModelIds) ?? []).filter(Boolean);
  const groupSelections = liveValue(config.enabledModelsByGroup);
  const hasGroupSelection = !ignoreGroupSelection
    && Object.prototype.hasOwnProperty.call(groupSelections ?? {}, group?.code);
  const groupWanted = Array.isArray(groupSelections?.[group?.code])
    ? groupSelections[group.code].filter(Boolean)
    : [];
  const scope = Array.isArray(group?.models) && !group.models.includes('*') ? new Set(group.models) : null;
  const profiles = [];
  for (const id of scope ? [...scope] : rawIds) {
    if (!id || typeof id !== 'string') continue;
    const meta = catalogMeta.getMeta(id, group?.code ?? 'default');
    if (!isChatModel(id, meta)) continue;
    if (wanted.length && !wanted.includes(id)) continue;
    if (hasGroupSelection && !groupWanted.includes(id)) continue;
    if (!scope && meta.hiddenInSelect && !(wanted.includes(id) || groupWanted.includes(id))) continue;
    if (!scope && !openaiFormatUsable(meta) && !(wanted.includes(id) || groupWanted.includes(id))) continue;
    profiles.push(toPiModel(id, meta, providerId, group));
  }
  profiles.sort((a, b) => a.id.localeCompare(b.id));
  return profiles;
}

async function fetchModelIds(apiKey) {
  const res = await fetch(`${OPENAI_BASE}/models`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`GET /v1/models -> HTTP ${res.status}`);
  const body = await res.json();
  const rows = body?.data ?? body?.models ?? [];
  return rows.map((row) => row?.id).filter(Boolean);
}

//#endregion

//#region pi-ai 认证桩（本路由没有 pi-ai 自己的凭据生命周期）

const INERT_AUTH = {
  credentials: {
    async read() { return undefined; },
    async list() { return []; },
    async modify() {
      throw new Error('dsh-connect-godagent: 本路由没有 pi-ai 凭据生命周期');
    },
    async delete() {
      throw new Error('dsh-connect-godagent: 本路由没有 pi-ai 凭据生命周期');
    },
  },
  async authContextEnv() { return undefined; },
  authContext: {
    async env() { return undefined; },
    async fileExists() { return false; },
  },
};

//#endregion

//#region HTTP 路由工具与安全闸

const MAX_BODY_BYTES = 64 * 1024;

class BodyTooLargeError extends Error {
  constructor() {
    super('request body exceeds 64 KiB limit');
    this.name = 'BodyTooLargeError';
  }
}

function sendJson(res, status, payload) {
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

function guardRoute(req, res, expectedMethod) {
  if (req.method !== expectedMethod) {
    sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
    return false;
  }
  const host = req.headers?.host;
  if (!host || typeof host !== 'string') {
    sendJson(res, 403, { ok: false, error: 'Missing Host header' });
    return false;
  }
  const origin = req.headers?.origin;
  if (origin !== undefined) {
    try {
      if (new URL(origin).host !== host) {
        sendJson(res, 403, { ok: false, error: 'Origin mismatch' });
        return false;
      }
    } catch {
      sendJson(res, 403, { ok: false, error: 'Invalid Origin header' });
      return false;
    }
  }
  return true;
}

function readJsonBody(req, limitBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limitBytes) {
        settled = true;
        chunks.length = 0;
        req.removeAllListeners('data');
        req.removeAllListeners('end');
        req.pause();
        reject(new BodyTooLargeError());
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        if (!raw) {
          resolve({});
          return;
        }
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new Error('请求体必须是 JSON 对象'));
          return;
        }
        resolve(parsed);
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    req.on('error', reject);
  });
}

//#endregion

//#region 插件配置

function volatile(schema) {
  if (typeof schema.volatile === 'function') return schema.volatile();
  return schema;
}

/** volatile 字段 resolve 后是 {get()} live reference，读取处统一解引用；普通值原样返回。 */
export function liveValue(value) {
  return value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value;
}

export const Config = z.object({
  enabled: volatile(z.boolean().default(true)).description('启用 God Agent (gptgod) 模型接入'),
  apiKey: volatile(z.string().default('').role('secret'))
    .description('gptgod API Key（sk-…，可选），仅用于 default 分组；独立登录后各分组自动签发临时令牌，留空即可'),
  enabledGroups: volatile(z.array(z.string()).default([]))
    .description('额外启用的分组 code（不含 default，default 由 defaultGroup 开关控制），每个分组一个独立模型清单与计费倍率。如 cc-cheap(0.4×)、codex(0.3×)、aws-vip(5×)'),
  defaultGroup: volatile(z.boolean().default(true))
    .description('是否挂载默认分组（1×）；取消后仅挂载 enabledGroups 中勾选的分组'),
  enabledModelIds: volatile(z.array(z.string()).default([]))
    .description('只启用这些模型 id（留空 = 自动接入全部聊天模型，跨所有启用分组生效）'),
  // 宿主 schemastery 的字典类型是 z.dict(inner)，没有 z.record。
  enabledModelsByGroup: volatile(z.dict(z.array(z.string())).default({}))
    .description('按分组只接入勾选的模型 id；未配置的分组接入全部模型，配置为空数组则该分组不接入任何模型'),
  refreshMinutes: volatile(z.number().step(1).min(5).default(30))
    .description('模型目录刷新周期（分钟）'),
}).description('God Agent (gptgod) 接入设置');

/** cordis 服务依赖：仅声明 llm（webServer 通过 ctx.inject 按需挂接，兼容无 webServer 的 CLI/冒烟环境）。 */
export const inject = ['llm'];
export const name = PLUGIN_ID;

/**
 * 模块级清理钩子。
 * cordis 只发 internal/plugin、internal/status、internal/commit、internal/dispatch 四类事件，
 * **不存在 'dispose' 事件**——所以 `ctx.on('dispose', ...)` 永远不会触发，旧注册会一直残留。
 * 清理必须挂在 `ctx.effect(() => () => cleanup)` 上（随插件 fiber 卸载执行）；
 * 这里再保留一份模块级引用，兜住同一模块实例被重复 apply 的极端情况。
 */
let lastRelease = null;

//#endregion

//#region 入口

export async function apply(ctx, config) {
  // 重载安全：先释放上一轮遗留的注册，避免 "an adapter for provider ... is already registered"。
  if (typeof lastRelease === 'function') {
    try { lastRelease(); } catch {}
    lastRelease = null;
  }

  const settingsNs = ctx.fiber?.entry?.options?.id ?? PLUGIN_ID;
  const state = await loadState();
  const tokenManager = createRuntimeTokenManager();
  const qrManager = createQrLoginManager();

  /** 运行时鉴权与目录状态（绝不保存或对外返回任何凭据原文）。 */
  let runtimeStatus = {
    authMode: state.auth?.source === 'standalone' ? 'standalone' : 'none',
    account: state.auth?.source === 'standalone' && state.auth?.email
      ? { uid: state.auth.uid ?? null, email: state.auth.email, credits: null, checkin: false }
      : null,
    lastError: null,
  };

  /** 每个 provider 一条：{providerId, group, apiKey, profiles(pi-ai), discovery[]}；目录刷新时整体替换。 */
  let currentEntries = [];
  /** PiAiAdapter 快照：providerId → resolved profile。 */
  let currentProfiles = new Map();

  const providerIdOf = (code) => (code === 'default' ? PROVIDER : `${PROVIDER}:${code}`);
  const displayNameOf = (group) => {
    const base = `${DISPLAY_NAME} · ${group.name || group.code}`;
    const mult = Number(group.multiplier ?? 1);
    return Number.isFinite(mult) && mult !== 1 ? `${base} (${mult}×)` : base;
  };

  const resolveTokenForGroup = async (groupCode) => {
    const explicitApiKey = liveValue(config.apiKey)?.trim?.() || '';
    try {
      return await tokenManager.resolveGroupToken(state, { groupCode, explicitApiKey });
    } catch {
      const entry = currentEntries.find((e) => e.group?.code === groupCode);
      return entry?.apiKey ?? (groupCode === 'default' ? explicitApiKey || undefined : undefined);
    }
  };

  /** 由分组清单重建全部 provider（每个分组一个 pi-ai Provider + 动态令牌解析）。 */
  const rebuildProfiles = (entries) => {
    currentEntries = entries;
    currentProfiles = new Map();
    for (const entry of entries) {
      const groupCode = entry.group.code;
      const piProvider = createProvider({
        id: entry.providerId,
        name: entry.displayName,
        baseUrl: OPENAI_BASE,
        auth: {
          apiKey: {
            name: 'gptgod API Key',
            async resolve() {
              const key = await resolveTokenForGroup(groupCode);
              if (!key) return undefined;
              return { auth: { apiKey: key }, source: PLUGIN_ID };
            },
          },
        },
        models: entry.profiles,
        api: openAICompletionsApi(),
      });
      currentProfiles.set(entry.providerId, {
        provider: entry.providerId,
        displayName: entry.displayName,
        piProvider,
        streamIdleTimeoutMs: 300_000,
        // 自建 profile 不经过 pi-ai 的配置解析；显式采用宿主默认图片预算。
        requestImagePixelBudget: 2048 * 2048,
        maxRequestImageBytes: 20 * 1024 * 1024,
        requestImageBudgetCount: 20,
        maxRequestImages: 50,
        imageOffloadCountQuantum: 10,
        retryPolicy: resolveRetryPolicy(undefined, `${PLUGIN_ID} retryPolicy`),
        configuredMaxTokens: new Map(),
        modelErrors: new Map(),
      });
    }
  };

  const discoveryOf = (providerId) =>
    currentEntries.find((e) => e.providerId === providerId)?.discovery ?? [];

  /**
   * 拉一次目录并落到 profiles；会话/密钥失败时保留状态错误并抛错。
   * forceGroups=true 时绕过 6h 分组缓存重拉（设置页保存后调用，避免新上线的分组
   * 因缓存过期而被当成「未知分组」丢弃——前端复选框列表是直连公开接口拉的，
   * 服务端若继续用旧缓存，就会出现「勾选不生效、取消勾选反而生效」的错位）。
   */
  const refreshCatalog = async ({ forceGroups = false } = {}) => {
    const wantedCodes = (liveValue(config.enabledGroups) ?? [])
      .map((c) => String(c).trim()).filter((c) => c && c !== 'default');
    const cachedGroups = state.groupsCache?.groups;
    const cachedCodes = new Set(cachedGroups?.map((g) => g.code));
    let allGroups;
    try {
      allGroups = await loadGroups(state, {
        force: forceGroups || wantedCodes.some((code) => !cachedCodes.has(code)),
      });
    } catch (error) {
      if (!cachedGroups?.length) throw error;
      // 上游暂不可用时仍按新配置过滤旧清单，让取消勾选继续生效。
      ctx.logger?.warn?.(`[${PLUGIN_ID}] 分组清单刷新失败，沿用缓存: ${error?.message}`);
      allGroups = cachedGroups;
    }
    const explicitApiKey = liveValue(config.apiKey)?.trim?.() || '';
    const authCtx = await resolveAuthContext(state, { explicitApiKey });

    runtimeStatus = {
      authMode: authCtx.authMode,
      account: authCtx.user
        ? {
            uid: authCtx.user.uid ?? null,
            email: authCtx.user.email ?? '',
            credits: authCtx.user.tokens ?? null,
            checkin: Boolean(authCtx.user.checkin),
          }
        : null,
      lastError: null,
    };

    const knownCodes = new Set(allGroups.map((g) => g.code));
    const unknown = wantedCodes.filter((c) => !knownCodes.has(c));
    if (unknown.length) {
      ctx.logger?.warn?.(`[${PLUGIN_ID}] 未知分组已忽略: ${unknown.join(', ')}（可用: ${[...knownCodes].slice(0, 8).join(', ')}…）`);
    }
    // default 分组由独立开关控制（可在设置页取消勾选）；enabledGroups 只管具名分组。
    const includeDefault = liveValue(config.defaultGroup) !== false;
    const enabledCodes = wantedCodes.filter((c) => knownCodes.has(c));
    if (includeDefault) enabledCodes.unshift('default');
    if (!enabledCodes.length) {
      ctx.logger?.warn?.(`[${PLUGIN_ID}] 未启用任何分组，模型目录为空（请在设置中勾选 default 或至少一个分组）`);
    }

    // 仅当启用的分组里有 '*' 通配清单时才需要 /v1/models 的全量 id（具名分组的 models 清单即权威）。
    const needsWildcardIds = enabledCodes.some((code) => {
      const models = allGroups.find((g) => g.code === code)?.models;
      return !(Array.isArray(models) && !models.includes('*'));
    });
    let ids = [];
    if (needsWildcardIds) {
      const tokenGroup = includeDefault ? 'default' : enabledCodes[0];
      const token = await tokenManager.resolveGroupToken(state, {
        groupCode: tokenGroup,
        explicitApiKey,
        authCtx,
      });
      try {
        ids = await fetchModelIds(token);
      } catch (err) {
        if (authCtx.user?.models?.length) {
          ids = authCtx.user.models.map((m) => m?.model).filter(Boolean);
        } else {
          throw err;
        }
      }
    }

    const localCapFallback = await loadCapIndex();
    const catalogMeta = buildModelCatalogMeta({ allGroups, user: authCtx.user, localCapFallback });

    const entries = [];
    for (const group of enabledCodes.map((code) => allGroups.find((g) => g.code === code))) {
      if (!group) continue;
      if (authCtx.authMode === 'apikey' && group.code !== 'default' && !state.apiKeys?.[group.code]?.key) {
        ctx.logger?.warn?.(`[${PLUGIN_ID}] 纯 API Key 模式下跳过未配置专用密钥的分组: ${group.code}`);
        continue;
      }
      const apiKey = await tokenManager.resolveGroupToken(state, {
        groupCode: group.code,
        explicitApiKey,
        authCtx,
      });
      if (!apiKey) continue;
      const profiles = buildModelProfiles(ids, catalogMeta, config, group, providerIdOf(group.code));
      // 设置页的可选清单：不受按组勾选影响，收窄后仍能把其它模型重新勾回来。
      const candidateIds = buildModelProfiles(ids, catalogMeta, config, group, providerIdOf(group.code), { ignoreGroupSelection: true }).map((m) => m.id);
      entries.push({
        providerId: providerIdOf(group.code),
        group,
        apiKey,
        profiles,
        candidateIds,
        discovery: profiles.map((m) => ({
          id: m.id,
          name: m.name,
          ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
          ...(m.maxTokens ? { maxTokens: m.maxTokens } : {}),
          ...(m.input ? { inputModalities: m.input } : {}),
        })),
        displayName: displayNameOf(group),
      });
    }

    entries.sort((a, b) =>
      Number(a.group.multiplier ?? 1) - Number(b.group.multiplier ?? 1)
      || (a.group.code === 'default' ? -1 : b.group.code === 'default' ? 1 : a.group.code.localeCompare(b.group.code)));
    rebuildProfiles(entries);
    await saveState(state);
    return entries;
  };

  const adapter = new PiAiAdapter({
    profiles: () => currentProfiles,
    resolveApiKey: async (provider) => {
      const entry = currentEntries.find((e) => e.providerId === provider);
      if (entry?.group?.code) return resolveTokenForGroup(entry.group.code);
      return resolveTokenForGroup('default');
    },
    auth: INERT_AUTH,
    // 图片输入：宿主把附件存成 durable attachment，适配器必须拿到 attachments 服务
    // 才能把图片引用转成 pi-ai 的图片块；缺了它会直接拒绝（UNSUPPORTED_CONTENT）。
    // 这里与内置 dsh-llm-pi-ai 插件保持一致的接线方式，按请求时解析，配置变更后不失效。
    resolveAttachments: () => ctx.get('attachments'),
    resolveImageAccess: (attachments, ref) => resolveImageAttachmentAccess(
      attachments,
      (hostPath) => ctx.get('fs')?.processPathFromHostPath(hostPath),
      ref,
    ),
  });

  let releases = [];
  const releaseAll = () => {
    releases.splice(0).forEach((release) => {
      try { release(); } catch {}
    });
  };

  // 重载安全：定时器与 LLM 注册都挂在 ctx.effect 上，fiber 卸载时必定执行。
  // （cordis 没有 'dispose' 事件，之前用 ctx.on('dispose') 注册的清理从未触发过。）
  const timers = new Set();
  const addTimer = (timer) => {
    timers.add(timer);
    timer.unref?.();
    return timer;
  };
  const cleanup = () => {
    for (const timer of timers) clearInterval(timer);
    timers.clear();
    releaseAll();
  };
  ctx.effect(() => () => {
    cleanup();
    if (lastRelease === cleanup) lastRelease = null;
  }, `${PLUGIN_ID}: dispose`);
  lastRelease = cleanup;

  const registerAll = (disabled = false) => {
    releaseAll();
    if (disabled) return;
    // 只注册真实存在的 route：PiAiAdapter 的 profiles 表就是它的身份表，
    // 注册一个没有 profile 的 provider 会让模型选择器报
    // `pi-ai adapter does not own provider "<id>"`（default 分组关闭时曾命中）。
    const providerIds = [...currentProfiles.keys()];
    if (providerIds.length > 0) {
      releases.push(ctx.llm.registerAdapter(providerIds, adapter));
    }
    releases.push(ctx.llm.registerConfigurableProviders(currentEntries.length
      ? currentEntries.map((entry) => ({
          provider: entry.providerId,
          displayName: entry.displayName,
          settingsNs,
          settingsPath: [],
          declared: false,
        }))
      : [{
          provider: PROVIDER,
          displayName: DISPLAY_NAME,
          settingsNs,
          settingsPath: [],
          declared: false,
        }]));
    releases.push(ctx.llm.registerModelDiscovery(settingsNs, async (request, signal) => {
      if (!currentEntries.length) {
        try { await syncCatalog(); } catch {}
      }
      signal?.throwIfAborted?.();
      const provider = request?.provider;
      if (provider) return discoveryOf(provider);
      return discoveryOf(PROVIDER);
    }));
  };

  const configFingerprint = () => JSON.stringify([
    liveValue(config.enabled),
    liveValue(config.apiKey),
    liveValue(config.enabledGroups),
    liveValue(config.defaultGroup),
    liveValue(config.enabledModelIds),
    liveValue(config.enabledModelsByGroup),
    liveValue(config.refreshMinutes),
  ]);
  let fingerprint = '';

  /**
   * 同步目录：enabled=false 时注销全部 provider（仍刷新鉴权状态），否则拉目录并挂载。
   * forceGroups=true 透传给 refreshCatalog，用于「用户刚改过分组勾选」的路径
   * （设置页保存、配置指纹巡检），确保新上线的分组不被 6h 缓存挡住。
   */
  const syncCatalog = async ({ forceGroups = false } = {}) => {
    fingerprint = configFingerprint();
    if (liveValue(config.enabled) === false) {
      rebuildProfiles([]);
      registerAll(true);
      const explicitApiKey = liveValue(config.apiKey)?.trim?.() || '';
      try {
        const authCtx = await resolveAuthContext(state, { explicitApiKey });
        runtimeStatus = {
          authMode: authCtx.authMode,
          account: authCtx.user
            ? {
                uid: authCtx.user.uid ?? null,
                email: authCtx.user.email ?? '',
                credits: authCtx.user.tokens ?? null,
                checkin: Boolean(authCtx.user.checkin),
              }
            : null,
          lastError: null,
        };
      } catch {
        runtimeStatus = {
          authMode: explicitApiKey ? 'apikey' : 'none',
          account: null,
          lastError: null,
        };
      }
      ctx.logger?.info?.(`[${PLUGIN_ID}] 已停用（设置页可重新开启）`);
      return [];
    }
    const entries = await refreshCatalog({ forceGroups });
    registerAll(false);
    return entries;
  };

  const handleSyncFailure = (error, { clearModels = false } = {}) => {
    const message = error?.message ?? String(error);
    const explicitApiKey = liveValue(config.apiKey)?.trim?.() || '';
    if (clearModels) {
      rebuildProfiles([]);
      registerAll(liveValue(config.enabled) === false);
    }
    runtimeStatus = {
      authMode: state.auth?.source === 'standalone' ? 'standalone' : (explicitApiKey ? 'apikey' : 'none'),
      account: state.auth?.source === 'standalone' && state.auth?.email
        ? { uid: state.auth.uid ?? null, email: state.auth.email, credits: null, checkin: false }
        : null,
      lastError: message,
    };
  };

  const buildStatusSnapshot = async () => {
    const explicitApiKey = liveValue(config.apiKey)?.trim?.() || '';
    let appFallbackAvailable = runtimeStatus.authMode === 'app-fallback';
    if (!appFallbackAvailable) {
      const hasCookie = Boolean(state.cookies?.length || (await readAppCookieHeader()));
      if (hasCookie) {
        appFallbackAvailable = true;
      } else if (runtimeStatus.authMode !== 'standalone' && process.platform === 'darwin') {
        const kc = await keychainReadToken();
        appFallbackAvailable = Boolean(kc.token);
      }
    }
    return {
      enabled: liveValue(config.enabled) !== false,
      authMode: runtimeStatus.authMode,
      account: runtimeStatus.account,
      hasExplicitApiKey: Boolean(explicitApiKey),
      appFallbackAvailable,
      groups: [
        ...(state.groupsCache?.groups ?? []).map((group) => ({
          code: group.code,
          name: group.name || '',
          multiplier: Number(group.multiplier ?? 1),
          models: Array.isArray(group.models) && group.models.length && !group.models.includes('*')
            ? group.models.filter((id) => id && id !== '*')
            : (currentEntries.find((entry) => entry.group.code === group.code)?.candidateIds ?? []),
          modelListAvailable: Array.isArray(group.models) && group.models.length > 0
            ? !group.models.includes('*') || currentEntries.some((entry) => entry.group.code === group.code)
            : false,
        })),
        ...currentEntries.filter((entry) => !(state.groupsCache?.groups ?? []).some((group) => group.code === entry.group.code)).map((entry) => ({
          code: entry.group.code,
          name: entry.group.name || '',
          multiplier: Number(entry.group.multiplier ?? 1),
          models: entry.candidateIds ?? entry.profiles.map((model) => model.id),
          modelListAvailable: true,
        })),
      ],
      providers: currentEntries.map((entry) => ({
        providerId: entry.providerId,
        groupCode: entry.group.code,
        displayName: entry.displayName,
        modelCount: entry.profiles.length,
      })),
      totalModels: currentEntries.reduce((sum, entry) => sum + entry.profiles.length, 0),
      lastError: runtimeStatus.lastError,
    };
  };

  // 启动即同步；失败不阻塞挂载（保留空目录，discovery 兜底再试）。
  let firstError;
  try {
    await syncCatalog();
  } catch (error) {
    firstError = error;
    handleSyncFailure(error, { clearModels: true });
    ctx.logger?.warn?.(`[${PLUGIN_ID}] 启动目录拉取失败（稍后自动重试）: ${error.message}`);
  }
  fingerprint = configFingerprint();

  // 注册宿主 Web 路由（供设置页管理独立登录、扫码轮询与目录刷新）
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (webCtx) => {
      webCtx.effect(() => {
        const disposers = [];
        const addRoute = (spec) => {
          disposers.push(webCtx.webServer.register(spec));
        };

        addRoute({
          kind: 'exact',
          path: ROUTES.status,
          handler: async (req, res) => {
            if (!guardRoute(req, res, 'GET')) return;
            try {
              const url = new URL(req.url ?? '/', 'http://127.0.0.1');
              if (url.searchParams.get('refresh') === '1') {
                try {
                  await syncCatalog();
                } catch (err) {
                  handleSyncFailure(err, { clearModels: true });
                }
              }
              sendJson(res, 200, { ok: true, ...(await buildStatusSnapshot()) });
            } catch (err) {
              sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
            }
          },
        });

        addRoute({
          kind: 'exact',
          path: ROUTES.login,
          handler: async (req, res) => {
            if (!guardRoute(req, res, 'POST')) return;
            try {
              const body = await readJsonBody(req);
              tokenManager.clear();
              await loginWithPassword(state, {
                email: body.email,
                password: body.password,
              });
              try {
                await syncCatalog();
              } catch (err) {
                handleSyncFailure(err);
              }
              sendJson(res, 200, { ok: true, ...(await buildStatusSnapshot()) });
            } catch (err) {
              const status = err instanceof BodyTooLargeError ? 413 : 400;
              sendJson(res, status, { ok: false, error: err?.message ?? String(err) });
            }
          },
        });

        addRoute({
          kind: 'exact',
          path: ROUTES.qr,
          handler: async (req, res) => {
            if (!guardRoute(req, res, 'POST')) return;
            try {
              const url = new URL(req.url ?? '/', 'http://127.0.0.1');
              const action = url.searchParams.get('action') || 'start';
              if (action === 'start') {
                const session = await qrManager.start();
                sendJson(res, 200, { ok: true, ...session });
                return;
              }
              if (action === 'poll') {
                const body = await readJsonBody(req);
                const loginId = String(body.loginId ?? '').trim();
                if (!loginId) {
                  sendJson(res, 400, { ok: false, error: 'loginId 不能为空' });
                  return;
                }
                const out = await qrManager.poll(state, loginId);
                if (out.status === 'approved') {
                  tokenManager.clear();
                  try {
                    await syncCatalog();
                  } catch (err) {
                    handleSyncFailure(err);
                  }
                  sendJson(res, 200, { ok: true, status: 'approved', ...(await buildStatusSnapshot()) });
                  return;
                }
                sendJson(res, 200, { ok: true, status: out.status });
                return;
              }
              sendJson(res, 400, { ok: false, error: `不支持的 action: ${action}` });
            } catch (err) {
              const status = err instanceof BodyTooLargeError ? 413 : 500;
              sendJson(res, status, { ok: false, error: err?.message ?? String(err) });
            }
          },
        });

        addRoute({
          kind: 'exact',
          path: ROUTES.logout,
          handler: async (req, res) => {
            if (!guardRoute(req, res, 'POST')) return;
            try {
              await logoutStandalone(state, { tokenManager });
              try {
                await syncCatalog();
              } catch (err) {
                handleSyncFailure(err, { clearModels: true });
              }
              sendJson(res, 200, { ok: true, ...(await buildStatusSnapshot()) });
            } catch (err) {
              sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
            }
          },
        });

        addRoute({
          kind: 'exact',
          path: ROUTES.refresh,
          handler: async (req, res) => {
            if (!guardRoute(req, res, 'POST')) return;
            try {
              // 设置页「保存」后立即调这里：强制重拉分组清单，避免新分组被 6h 缓存挡住。
              await syncCatalog({ forceGroups: true });
              sendJson(res, 200, { ok: true, ...(await buildStatusSnapshot()) });
            } catch (err) {
              handleSyncFailure(err, { clearModels: true });
              sendJson(res, 200, { ok: false, error: err?.message ?? String(err), ...(await buildStatusSnapshot()) });
            }
          },
        });

        return () => {
          for (const dispose of disposers) {
            try { dispose(); } catch {}
          }
        };
      }, `${PLUGIN_ID}: web routes`);
    });
  }

  // 周期刷新目录（模型上下线与令牌预刷新）。
  addTimer(setInterval(() => {
    syncCatalog().catch((error) => {
      handleSyncFailure(error);
      ctx.logger?.debug?.(`[${PLUGIN_ID}] 目录刷新失败: ${error.message}`);
    });
  }, Math.max(5, liveValue(config.refreshMinutes) ?? 30) * 60_000));

  // volatile-only 的配置变更不会重载插件，这里每 60s 比对一次配置指纹作为兜底补偿。
  addTimer(setInterval(() => {
    let next;
    try { next = configFingerprint(); } catch { return; }
    if (next === fingerprint) return;
    fingerprint = next;
    ctx.logger?.info?.(`[${PLUGIN_ID}] 检测到配置变更，重建模型目录…`);
    // 配置变了（尤其是分组勾选）→ 强制重拉分组清单，不让 6h 缓存挡住刚上线的分组。
    syncCatalog({ forceGroups: true }).catch((error) => {
      handleSyncFailure(error);
      ctx.logger?.warn?.(`[${PLUGIN_ID}] 配置变更后的目录重建失败: ${error.message}`);
    });
  }, 60_000));

  const summary = currentEntries
    .map((e) => `${e.group.code}=${e.profiles.length}`)
    .join(', ');
  ctx.logger?.info?.(`[${PLUGIN_ID}] 已挂载分组模型 ${currentEntries.reduce((n, e) => n + e.profiles.length, 0)} 个（${summary}）` +
    (firstError ? `（启动时目录拉取失败: ${firstError.message}）` : ''));
}

//#endregion
