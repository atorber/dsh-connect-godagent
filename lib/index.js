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
import { resolveRetryPolicy } from '@deepseek-ai/dsh-llm';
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

export async function loadGroups(state) {
  return coreLoadGroups(state);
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
 * 展示严格按接口返回原样：official 为 USD（$/百万 token，与 gptgod 官网一致），times/token/characters 为积分（次/秒/tok/字符）。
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
      suffix: ` · $${fmt(input)}/$${fmt(output)}`,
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
function buildModelProfiles(rawIds, catalogMeta, config, group, providerId) {
  const wanted = (liveValue(config.enabledModelIds) ?? []).filter(Boolean);
  const scope = Array.isArray(group?.models) && !group.models.includes('*') ? new Set(group.models) : null;
  const profiles = [];
  for (const id of scope ? [...scope] : rawIds) {
    if (!id || typeof id !== 'string') continue;
    const meta = catalogMeta.getMeta(id, group?.code ?? 'default');
    if (!isChatModel(id, meta)) continue;
    if (wanted.length && !wanted.includes(id)) continue;
    if (!scope && meta.hiddenInSelect && !(wanted.length && wanted.includes(id))) continue;
    if (!scope && !openaiFormatUsable(meta) && !(wanted.length && wanted.includes(id))) continue;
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

  /** 每个启用分组一条（内部路由用）：{providerId, group, apiKey, profiles(pi-ai), discovery[]}；目录刷新时整体替换。 */
  let currentEntries = [];
  /** 平铺路由表：modelId → 分组 code（同名模型取计费最低的分组）。 */
  let modelGroupIndex = new Map();
  /** PiAiAdapter 快照：providerId → resolved profile。 */
  let currentProfiles = new Map();

  const providerIdOf = (code) => (code === 'default' ? PROVIDER : `${PROVIDER}:${code}`);

  const resolveTokenForGroup = async (groupCode) => {
    const explicitApiKey = liveValue(config.apiKey)?.trim?.() || '';
    try {
      return await tokenManager.resolveGroupToken(state, { groupCode, explicitApiKey });
    } catch {
      const entry = currentEntries.find((e) => e.group?.code === groupCode);
      return entry?.apiKey ?? (groupCode === 'default' ? explicitApiKey || undefined : undefined);
    }
  };

  /**
   * 平铺模型目录：所有启用分组的模型去重后合并进单一 `godagent` provider，
   * 模型选择器里不再先选分组再选模型——与内置 provider 一样直接平铺选择。
   * 同名模型在多个分组同时启用时，自动路由到「计费最低」的分组
   * （比较 input_price × 分组倍率；倍率只用于挑路由，展示价仍按接口原样）。
   * 请求时由 api 包装按 modelId 从 modelGroupIndex 取对应分组令牌；
   * 令牌解析本身仍是异步的（adapter 的 resolveApiKey 兜底 + 周期刷新预热）。
   */
  const routingApi = () => {
    const inner = openAICompletionsApi();
    const pickToken = (model, fallback) => {
      const groupCode = modelGroupIndex.get(model?.id);
      if (groupCode) {
        const snap = tokenManager.snapshot().get(groupCode);
        if (snap && snap.expiresAt - Date.now() > 10_000) return snap.token;
        // 快照缺失/临期：后台续期一次（不阻塞本次请求），本次退回 provider 级令牌。
        resolveTokenForGroup(groupCode).catch(() => {});
      }
      return fallback;
    };
    const wrap = (fn) => (model, context, options) => {
      const apiKey = pickToken(model, options?.apiKey);
      return fn(model, context, apiKey && apiKey !== options?.apiKey ? { ...options, apiKey } : options);
    };
    return { stream: wrap(inner.stream), streamSimple: wrap(inner.streamSimple) };
  };

  /** 模型在两个分组间的路由排序：先比 input_price × 分组倍率（计费口径），再比倍率、default 优先、code 字典序。 */
  const effectivePriceOf = (entry, modelId) => {
    const inp = Number(entry?.group?.pricing?.[modelId]?.input_price);
    const mult = Number(entry?.group?.multiplier) || 1;
    return Number.isFinite(inp) ? inp * mult : Infinity;
  };
  const ranksLower = (a, b, modelId) => {
    const pa = effectivePriceOf(a, modelId);
    const pb = effectivePriceOf(b, modelId);
    if (pa !== pb) return pa < pb;
    const ma = Number(a.group?.multiplier) || 1;
    const mb = Number(b.group?.multiplier) || 1;
    if (ma !== mb) return ma < mb;
    if (a.group?.code === 'default') return true;
    if (b.group?.code === 'default') return false;
    return String(a.group?.code).localeCompare(String(b.group?.code)) < 0;
  };

  /** 由分组清单重建平铺 provider（单一 godagent route + 按模型路由的令牌解析）。 */
  const rebuildProfiles = (entries) => {
    currentEntries = entries;
    currentProfiles = new Map();
    const models = [];
    const holder = new Map(); // modelId → { entry, profile }
    for (const entry of entries) {
      for (const profile of entry.profiles) {
        const cur = holder.get(profile.id);
        if (!cur || ranksLower(entry, cur.entry, profile.id)) {
          holder.set(profile.id, { entry, profile });
        }
      }
    }
    modelGroupIndex = new Map([...holder].map(([id, { entry }]) => [id, entry.group?.code]));
    for (const { profile } of holder.values()) models.push(profile);
    models.sort((a, b) => a.id.localeCompare(b.id));
    if (models.length) {
      const fallbackGroupCode = entries.find((e) => e.group?.code === 'default')?.group?.code
        ?? entries[0]?.group?.code ?? 'default';
      const piProvider = createProvider({
        id: PROVIDER,
        name: DISPLAY_NAME,
        baseUrl: OPENAI_BASE,
        auth: {
          apiKey: {
            name: 'gptgod API Key',
            async resolve() {
              const key = await resolveTokenForGroup(fallbackGroupCode);
              if (!key) return undefined;
              return { auth: { apiKey: key }, source: PLUGIN_ID };
            },
          },
        },
        models,
        api: routingApi(),
      });
      currentProfiles.set(PROVIDER, {
        provider: PROVIDER,
        displayName: DISPLAY_NAME,
        piProvider,
        streamIdleTimeoutMs: 300_000,
        retryPolicy: resolveRetryPolicy(undefined, `${PLUGIN_ID} retryPolicy`),
        configuredMaxTokens: new Map(),
        modelErrors: new Map(),
      });
    }
  };

  /** 平铺路由只有一个 provider：合并全部分组的去重模型作为 discovery。 */
  const flatDiscovery = () => {
    const seen = new Map();
    for (const entry of currentEntries) {
      for (const item of entry.discovery) {
        if (!seen.has(item.id)) seen.set(item.id, item);
      }
    }
    return [...seen.values()];
  };

  /** 拉一次目录并落到 profiles；会话/密钥失败时保留状态错误并抛错。 */
  const refreshCatalog = async () => {
    const allGroups = await loadGroups(state);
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

    const wantedCodes = (liveValue(config.enabledGroups) ?? [])
      .map((c) => String(c).trim()).filter(Boolean);
    const knownCodes = new Set(allGroups.map((g) => g.code));
    const unknown = wantedCodes.filter((c) => !knownCodes.has(c));
    if (unknown.length) {
      ctx.logger?.warn?.(`[${PLUGIN_ID}] 未知分组已忽略: ${unknown.join(', ')}（可用: ${[...knownCodes].slice(0, 8).join(', ')}…）`);
    }
    // default 分组由独立开关控制（可在设置页取消勾选）；enabledGroups 只管具名分组。
    const includeDefault = liveValue(config.defaultGroup) !== false;
    const enabledCodes = wantedCodes.filter((c) => knownCodes.has(c) && c !== 'default');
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
      entries.push({
        providerId: providerIdOf(group.code),
        group,
        apiKey,
        profiles,
        discovery: profiles.map((m) => ({
          id: m.id,
          name: m.name,
          ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
          ...(m.maxTokens ? { maxTokens: m.maxTokens } : {}),
          ...(m.input ? { inputModalities: m.input } : {}),
        })),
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
      return resolveTokenForGroup('default');
    },
    auth: INERT_AUTH,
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
    releases.push(ctx.llm.registerConfigurableProviders([{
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
      return flatDiscovery();
    }));
  };

  const configFingerprint = () => JSON.stringify([
    liveValue(config.enabled),
    liveValue(config.apiKey),
    liveValue(config.enabledGroups),
    liveValue(config.defaultGroup),
    liveValue(config.enabledModelIds),
    liveValue(config.refreshMinutes),
  ]);
  let fingerprint = '';

  /** 同步目录：enabled=false 时注销全部 provider（仍刷新鉴权状态），否则拉目录并挂载。 */
  const syncCatalog = async () => {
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
    const entries = await refreshCatalog();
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
      groups: currentEntries.map((entry) => ({
        code: entry.group.code,
        name: entry.group.name,
        multiplier: entry.group.multiplier ?? 1,
        modelCount: entry.profiles.length,
      })),
      totalModels: currentProfiles.get(PROVIDER)?.piProvider.getModels().length ?? 0,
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
              await syncCatalog();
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
    syncCatalog().catch((error) => {
      handleSyncFailure(error);
      ctx.logger?.warn?.(`[${PLUGIN_ID}] 配置变更后的目录重建失败: ${error.message}`);
    });
  }, 60_000));

  const summary = currentEntries
    .map((e) => `${e.group.code}=${e.profiles.length}`)
    .join(', ');
  ctx.logger?.info?.(`[${PLUGIN_ID}] 平铺挂载 ${currentProfiles.get(PROVIDER)?.piProvider.getModels().length ?? 0} 个模型（分组: ${summary}）` +
    (firstError ? `（启动时目录拉取失败: ${firstError.message}）` : ''));
}

//#endregion
