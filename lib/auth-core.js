/**
 * dsh-connect-godagent · 独立鉴权、设备令牌与模型目录核心。
 *
 * 仅依赖 Node 标准库与 `./qr.js`，不引用 `@deepseek-ai/*`，
 * 便于脱离 DSH 宿主独立运行与单测。
 *
 * 凭据解析优先级（4 级回退）：
 *   1. 插件独立登录会话（`state.auth.source === 'standalone'`）：Cookie → refresh_token 轮换 → passwordMd5 重登；
 *   2. 本机 God Agent 桌面端凭据自动回退（仅未独立登录时）：`state.cookies` / App `.cookies` → macOS Keychain；
 *   3. 纯 API Key 模式（配置 `apiKey` `sk-…`）；
 *   4. 无可用凭据时给出明确提示。
 */
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { encodeQrSvg } from './qr.js';

const execFileP = promisify(execFile);

export const PLUGIN_ID = 'dsh-connect-godagent';
export const API_BASE = 'https://gptgod.online/api';
export const OPENAI_BASE = 'https://api.gptgod.online/v1';
export const SITE_BASE = 'https://gptgod.online';

export const ROUTES = Object.freeze({
  status: '/plugins/dsh-connect-godagent/status',
  login: '/plugins/dsh-connect-godagent/auth/login',
  qr: '/plugins/dsh-connect-godagent/auth/qr',
  logout: '/plugins/dsh-connect-godagent/auth/logout',
  refresh: '/plugins/dsh-connect-godagent/catalog/refresh',
});

export const GA_CACHE_DIR = path.join(os.homedir(), 'Library', 'Caches', 'com.xiangsx.godagent');
export const GA_COOKIES_FILE = path.join(GA_CACHE_DIR, '.cookies');
export const GA_DATA_DIR = path.join(os.homedir(), 'Library', 'Application Support', 'com.xiangsx.godagent');
export const GA_CAP_CACHE = path.join(GA_DATA_DIR, 'cap-cache.json');

export const KEYCHAIN_SERVICE = 'com.xiangsx.godagent';
export const KEYCHAIN_ACCOUNT = 'auth.refresh_token';

export const STATE_DIR = path.join(os.homedir(), '.dsh', 'godagent-connect');
export const STATE_FILE = path.join(STATE_DIR, 'state.json');

const API_KEY_TITLE = 'DSH GodAgent';
const SECRET_KEYS = ['secret', 'key', 'api_key', 'apiKey', 'secret_full'];
const GROUPS_CACHE_TTL_MS = 6 * 3600_000;
const TOKEN_RENEW_BUFFER_MS = 3600_000;

/** 明显不是聊天模型的 id 片段（图像/语音/视频/向量化/审核/批量类）。 */
export const NON_CHAT_RE = /(embed|whisper|tts|suno|dall[-.]?e|flux|midjourney|^mj|stable[- ]?diffusion|^sd[0-9x]|sora|veo|kling|runway|pika|luma|pixverse|hailuo|vidu|seedance|seedream|cogvideo|wan[-.]?x?|hidream|recraft|ideogram|gpt-image|image|video|music|audio|voice|asr|ocr|rerank|moderation|guard|clip|caption|transcribe|realtime|bge-|jina-clip|batch|gpts)/i;

const API_ERROR_MESSAGES = {
  [-2]: '参数校验失败',
  [-3]: '接口不存在',
  [-4]: '尚未登录或会话已过期',
  [-5]: '当前账号无此操作权限',
  [-6]: '账号或密码错误',
  [-7]: '用户不存在',
  [-10]: '请求过于频繁，请稍后再试',
  [-20]: '邮箱格式不正确',
  [-23]: '触发安全风控，请改用网页授权扫码登录',
};

export class GptGodApiError extends Error {
  constructor(message, { apiCode, httpStatus, body } = {}) {
    super(message);
    this.name = 'GptGodApiError';
    this.apiCode = apiCode;
    this.httpStatus = httpStatus;
    this.body = body;
  }
}

export function md5Hex(text) {
  return crypto.createHash('md5').update(String(text ?? ''), 'utf8').digest('hex');
}

export function platformTag(platform = process.platform) {
  if (platform === 'darwin') return 'macos';
  if (platform === 'win32') return 'windows';
  if (platform === 'linux') return 'linux';
  return String(platform || 'linux');
}

export function ensureDeviceId(state) {
  if (!state.deviceId || typeof state.deviceId !== 'string') {
    state.deviceId = crypto.randomUUID();
  }
  return state.deviceId;
}

//#region 状态持久化

export async function loadState(stateFile = STATE_FILE) {
  try {
    return JSON.parse(await readFile(stateFile, 'utf8'));
  } catch {
    return {};
  }
}

export async function saveState(state, stateFile = STATE_FILE) {
  await mkdir(path.dirname(stateFile), { recursive: true });
  await writeFile(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });
  await chmod(stateFile, 0o600).catch(() => {});
}

//#endregion

//#region HTTP 与 Cookie 工具

export function collectSetCookies(res) {
  const raw = res?.headers?.getSetCookie?.() ?? [];
  return raw.map((line) => String(line).split(';')[0].trim()).filter(Boolean);
}

export function mergeCookiePairs(existing = [], incoming = []) {
  const map = new Map();
  for (const list of [existing, incoming]) {
    for (const pair of list) {
      const idx = String(pair).indexOf('=');
      if (idx <= 0) continue;
      map.set(pair.slice(0, idx).trim(), pair.trim());
    }
  }
  return [...map.values()];
}

function buildApiUrl(pathname, query) {
  const url = new URL(`${API_BASE}${pathname}`);
  if (query && typeof query === 'object') {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
  }
  return url.toString();
}

export async function gptgodRequest(pathname, options = {}) {
  const {
    method,
    query,
    json,
    cookieHeader,
    headers = {},
    timeoutMs = 20000,
    fetchImpl = globalThis.fetch,
  } = options;

  const url = buildApiUrl(pathname, query);
  const reqHeaders = {
    'User-Agent': 'DSH-GodAgent/0.2.0',
    ...(cookieHeader ? { Cookie: cookieHeader } : {}),
    ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...headers,
  };

  const res = await fetchImpl(url, {
    method: method ?? (json !== undefined ? 'POST' : 'GET'),
    headers: reqHeaders,
    ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const setCookies = collectSetCookies(res);
  const body = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, body, setCookies };
}

function formatApiError(res, fallbackPrefix) {
  const code = res?.body?.code;
  const msg = (code !== undefined && API_ERROR_MESSAGES[code]) || res?.body?.msg || `HTTP ${res?.status ?? '?'}`;
  return new GptGodApiError(`${fallbackPrefix}：${msg}`, {
    apiCode: code,
    httpStatus: res?.status,
    body: res?.body,
  });
}

function isNotDeployed(res) {
  return res?.status === 404 || res?.body?.code === -3;
}

function isAuthRejected(err) {
  const status = err?.httpStatus;
  const code = err?.apiCode;
  return status === 401 || code === -4 || code === -6 || code === -7;
}

//#endregion

//#region 本机 God Agent 桌面端回退读取

export async function readAppCookieHeader(cookiesFile = GA_COOKIES_FILE) {
  try {
    const rows = JSON.parse(await readFile(cookiesFile, 'utf8'));
    const pairs = rows
      .map((row) => String(row.raw_cookie ?? '').split(';')[0].trim())
      .filter(Boolean);
    return pairs.length ? pairs.join('; ') : undefined;
  } catch {
    return undefined;
  }
}

export async function keychainReadToken() {
  if (process.platform !== 'darwin') return {};
  try {
    const { stdout } = await execFileP('security', [
      'find-generic-password', '-s', KEYCHAIN_SERVICE, '-w',
    ], { timeout: 5000 });
    const parsed = JSON.parse(stdout.trim());
    return { token: parsed.token, email: parsed.email };
  } catch {
    return {};
  }
}

export async function keychainWriteToken(token, email) {
  if (process.platform !== 'darwin') return;
  const payload = JSON.stringify({ email: email ?? '', token });
  await execFileP('security', [
    'add-generic-password', '-s', KEYCHAIN_SERVICE,
    '-a', KEYCHAIN_ACCOUNT, '-U', '-w', payload,
  ], { timeout: 5000 });
}

//#endregion

//#region 上游账户与分组目录接口

/**
 * 读取账户信息与模型列表（优先 GET /api/god-agent/info，404 时回退 POST /api/user/info）。
 */
export async function fetchAccountInfo(cookieHeader, {
  group = 'default',
  caps = true,
  models = true,
  fetchImpl = globalThis.fetch,
} = {}) {
  let res = await gptgodRequest('/god-agent/info', {
    method: 'GET',
    query: {
      group,
      ...(caps ? { caps: '1' } : {}),
      ...(models === false ? { models: '0' } : {}),
    },
    cookieHeader,
    fetchImpl,
  });

  if (isNotDeployed(res)) {
    res = await gptgodRequest('/user/info', {
      method: 'POST',
      json: {},
      cookieHeader,
      fetchImpl,
    });
  }

  if (!res.ok || res.body?.code !== 0 || !res.body?.data?.uid) {
    throw formatApiError(res, '获取 gptgod 账户信息失败');
  }
  return res.body.data;
}

/**
 * 拉取 gptgod 分组目录（公开接口，无需认证；带 ?caps=1 能力字典）。
 * 缓存 6 小时；旧版无 withCaps 标记的缓存会自动失效重拉。
 */
export async function loadGroups(state, {
  stateFile = STATE_FILE,
  fetchImpl = globalThis.fetch,
  force = false,
} = {}) {
  const cached = state.groupsCache;
  if (!force && cached?.withCaps === true && cached?.groups?.length && Date.now() - cached.at < GROUPS_CACHE_TTL_MS) {
    return cached.groups;
  }

  let res = await gptgodRequest('/god-agent/groups', {
    method: 'GET',
    query: { caps: '1' },
    timeoutMs: 15000,
    fetchImpl,
  });
  if (isNotDeployed(res)) {
    res = await gptgodRequest('/user/groups', {
      method: 'GET',
      query: { with_cap: '1' },
      timeoutMs: 15000,
      fetchImpl,
    });
  }

  if (!res.ok || res.body?.code !== 0 || !Array.isArray(res.body.data)) {
    throw formatApiError(res, '拉取 gptgod 分组目录失败');
  }
  const groups = res.body.data.filter((g) => g?.code);
  state.groupsCache = { at: Date.now(), withCaps: true, groups };
  await saveState(state, stateFile);
  return groups;
}

//#endregion

//#region 独立登录与退出

async function describeLoginSession(cookieHeader, fetchImpl) {
  await gptgodRequest('/user/logins/describe', {
    method: 'POST',
    json: {
      client: 'DSH GodAgent',
      device_name: os.hostname(),
      platform: platformTag(),
      app_version: '0.2.0',
    },
    cookieHeader,
    timeoutMs: 8000,
    fetchImpl,
  }).catch(() => {});
}

async function issueStandaloneRefreshToken(cookieHeader, fetchImpl) {
  try {
    const res = await gptgodRequest('/user/app-refresh-token', {
      method: 'POST',
      json: {},
      cookieHeader,
      fetchImpl,
    });
    if (res.ok && res.body?.code === 0 && res.body.data?.refresh_token) {
      return res.body.data.refresh_token;
    }
  } catch {}
  return undefined;
}

/**
 * 邮箱 + 密码独立登录（密码在本地做 MD5 后提交，不写 macOS Keychain）。
 */
export async function loginWithPassword(state, {
  email,
  password,
  stateFile = STATE_FILE,
  fetchImpl = globalThis.fetch,
} = {}) {
  const cleanEmail = String(email ?? '').trim();
  const rawPassword = String(password ?? '');
  if (!cleanEmail) throw new Error('请输入 gptgod 邮箱账号');
  if (!rawPassword) throw new Error('请输入登录密码');

  const passwordMd5 = md5Hex(rawPassword);
  const res = await gptgodRequest('/user/login', {
    method: 'POST',
    json: { email: cleanEmail, password: passwordMd5, auto_login: true },
    fetchImpl,
  });
  if (!res.ok || res.body?.code !== 0) {
    throw formatApiError(res, '邮箱密码登录失败');
  }
  if (!res.setCookies.length) {
    throw new Error('邮箱密码登录失败：服务端未返回会话 Cookie');
  }

  const cookies = mergeCookiePairs([], res.setCookies);
  const cookieHeader = cookies.join('; ');
  const refreshToken = await issueStandaloneRefreshToken(cookieHeader, fetchImpl);
  const user = await fetchAccountInfo(cookieHeader, { group: 'default', caps: true, fetchImpl });

  state.auth = {
    source: 'standalone',
    uid: user.uid,
    email: user.email || cleanEmail,
    cookies,
    ...(refreshToken ? { refreshToken } : { passwordMd5 }),
  };
  await saveState(state, stateFile);
  void describeLoginSession(cookieHeader, fetchImpl);
  return { authMode: 'standalone', cookieHeader, user };
}

/**
 * 扫码 / 网页短码授权登录管理器（`secret` 仅保留在服务端内存，绝不返回给前端）。
 */
export function createQrLoginManager({ fetchImpl = globalThis.fetch } = {}) {
  const sessions = new Map();

  const cleanup = () => {
    const now = Date.now();
    for (const [id, session] of sessions.entries()) {
      if (now - session.createdAt > 5 * 60_000 || now > session.expiresAt + 120_000) {
        sessions.delete(id);
      }
    }
  };

  return {
    async start() {
      cleanup();
      const res = await gptgodRequest('/user/qr-auth/create', {
        method: 'POST',
        json: {
          platform: platformTag(),
          device_name: `DSH (${os.hostname()})`,
          app_version: '0.2.0',
        },
        fetchImpl,
      });
      if (!res.ok || res.body?.code !== 0 || !res.body.data?.code || !res.body.data?.secret) {
        throw formatApiError(res, '创建网页授权二维码失败');
      }

      const code = String(res.body.data.code);
      const secret = String(res.body.data.secret);
      const expiresIn = Math.max(30, Number(res.body.data.expires_in) || 180);
      const expiresAt = Date.now() + expiresIn * 1000;
      const loginId = crypto.randomUUID();
      const url = `${SITE_BASE}/qr?c=${encodeURIComponent(code)}`;
      const displayCode = code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;

      sessions.set(loginId, {
        code,
        secret,
        url,
        displayCode,
        expiresAt,
        createdAt: Date.now(),
      });

      return {
        loginId,
        code,
        displayCode,
        url,
        expiresAt,
        qr: encodeQrSvg(url),
      };
    },

    async poll(state, loginId, { stateFile = STATE_FILE } = {}) {
      const session = sessions.get(loginId);
      if (!session || Date.now() > session.expiresAt + 5000) {
        sessions.delete(loginId);
        return { status: 'expired' };
      }

      const pollRes = await gptgodRequest('/user/qr-auth/poll', {
        method: 'POST',
        json: { code: session.code, secret: session.secret },
        fetchImpl,
      });
      if (!pollRes.ok || pollRes.body?.code !== 0) {
        throw formatApiError(pollRes, '轮询授权状态失败');
      }

      const data = pollRes.body.data ?? {};
      const status = data.status;

      if (status === 'pending' || status === 'scanned') {
        if (Date.now() > session.expiresAt + 5000) {
          sessions.delete(loginId);
          return { status: 'expired' };
        }
        return { status };
      }

      if (status === 'rejected' || status === 'expired') {
        sessions.delete(loginId);
        return { status };
      }

      if (status === 'approved') {
        sessions.delete(loginId);
        if (!data.token) {
          throw new Error('授权已确认但未返回登录凭据 token');
        }
        const loginRes = await gptgodRequest('/user/app-token-login', {
          method: 'POST',
          json: { token: data.token },
          fetchImpl,
        });
        if (!loginRes.ok || loginRes.body?.code !== 0 || !loginRes.setCookies.length) {
          throw formatApiError(loginRes, '使用授权 token 登录失败');
        }

        const cookies = mergeCookiePairs([], loginRes.setCookies);
        const cookieHeader = cookies.join('; ');
        const refreshToken = await issueStandaloneRefreshToken(cookieHeader, fetchImpl);
        const user = await fetchAccountInfo(cookieHeader, { group: 'default', caps: true, fetchImpl });

        state.auth = {
          source: 'standalone',
          uid: user.uid,
          email: user.email || loginRes.body.data?.email || '',
          cookies,
          ...(refreshToken ? { refreshToken } : {}),
        };
        await saveState(state, stateFile);
        void describeLoginSession(cookieHeader, fetchImpl);
        return { status: 'approved', user, cookieHeader };
      }

      throw new Error(`未知的扫码授权状态：${String(status)}`);
    },
  };
}

/**
 * 退出插件独立登录态（吊销内存中的 gat- 令牌并清空 state.auth，保留桌面 App 本地文件与 Keychain）。
 */
export async function logoutStandalone(state, {
  stateFile = STATE_FILE,
  fetchImpl = globalThis.fetch,
  tokenManager,
} = {}) {
  const oldCookie = state.auth?.cookies?.length ? state.auth.cookies.join('; ') : undefined;
  if (tokenManager && typeof tokenManager.revokeAll === 'function') {
    await tokenManager.revokeAll(oldCookie).catch(() => {});
  }
  if (oldCookie) {
    await gptgodRequest('/user/logout', {
      method: 'POST',
      json: {},
      cookieHeader: oldCookie,
      fetchImpl,
    }).catch(() => {});
  }
  delete state.auth;
  await saveState(state, stateFile);
}

//#endregion

//#region 4 级鉴权解析链

async function resolveStandaloneAuth(state, { stateFile, fetchImpl, forceRefresh }) {
  const auth = state.auth;
  if (!auth || auth.source !== 'standalone') return undefined;

  if (!forceRefresh && auth.cookies?.length) {
    const cookieHeader = auth.cookies.join('; ');
    try {
      const user = await fetchAccountInfo(cookieHeader, { group: 'default', caps: true, fetchImpl });
      return { authMode: 'standalone', cookieHeader, user };
    } catch (err) {
      if (!isAuthRejected(err) && !auth.refreshToken && !auth.passwordMd5) throw err;
    }
  }

  if (auth.refreshToken) {
    const res = await gptgodRequest('/user/app-refresh-login', {
      method: 'POST',
      json: { refresh_token: auth.refreshToken },
      fetchImpl,
    });
    if (res.ok && res.body?.code === 0 && res.body.data?.refresh_token) {
      auth.refreshToken = res.body.data.refresh_token;
      if (res.setCookies.length) {
        auth.cookies = mergeCookiePairs(auth.cookies, res.setCookies);
      }
      await saveState(state, stateFile);
      if (auth.cookies?.length) {
        const cookieHeader = auth.cookies.join('; ');
        const user = await fetchAccountInfo(cookieHeader, { group: 'default', caps: true, fetchImpl });
        auth.uid = user.uid;
        auth.email = user.email || auth.email;
        await saveState(state, stateFile);
        return { authMode: 'standalone', cookieHeader, user };
      }
    } else if (res.body?.code === -2 || res.body?.code === -7) {
      delete auth.refreshToken;
      await saveState(state, stateFile);
    }
  }

  if (auth.passwordMd5 && auth.email) {
    const res = await gptgodRequest('/user/login', {
      method: 'POST',
      json: { email: auth.email, password: auth.passwordMd5, auto_login: true },
      fetchImpl,
    });
    if (res.ok && res.body?.code === 0 && res.setCookies.length) {
      auth.cookies = mergeCookiePairs([], res.setCookies);
      const cookieHeader = auth.cookies.join('; ');
      const rt = await issueStandaloneRefreshToken(cookieHeader, fetchImpl);
      if (rt) {
        auth.refreshToken = rt;
        delete auth.passwordMd5;
      }
      await saveState(state, stateFile);
      const user = await fetchAccountInfo(cookieHeader, { group: 'default', caps: true, fetchImpl });
      return { authMode: 'standalone', cookieHeader, user };
    }
    if (res.body?.code === -6 || res.body?.code === -7) {
      delete auth.passwordMd5;
      await saveState(state, stateFile);
    }
  }

  return undefined;
}

async function resolveAppFallbackAuth(state, {
  stateFile,
  fetchImpl,
  forceRefresh,
  appCookiesFile,
  keychainRead,
  keychainWrite,
}) {
  if (!forceRefresh) {
    const candidates = [];
    if (state.cookies?.length) candidates.push(state.cookies.join('; '));
    const appCookie = await readAppCookieHeader(appCookiesFile);
    if (appCookie && !candidates.includes(appCookie)) candidates.push(appCookie);

    for (const cookieHeader of candidates) {
      try {
        const user = await fetchAccountInfo(cookieHeader, { group: 'default', caps: true, fetchImpl });
        state.cookies = cookieHeader.split('; ').filter(Boolean);
        await saveState(state, stateFile);
        return { authMode: 'app-fallback', cookieHeader, user };
      } catch {}
    }
  }

  const canReadKeychain = keychainRead !== keychainReadToken || process.platform === 'darwin';
  if (!canReadKeychain) return undefined;

  const { token, email } = await keychainRead();
  if (!token) return undefined;

  const res = await gptgodRequest('/user/app-refresh-login', {
    method: 'POST',
    json: { refresh_token: token },
    fetchImpl,
  });
  if (!res.ok || res.body?.code !== 0 || !res.body.data?.refresh_token) {
    return undefined;
  }

  // 单次轮换：必须立刻写回 Keychain，避免影响本机 God Agent App 冷启动登录态
  await keychainWrite(res.body.data.refresh_token, email);

  const fresh = mergeCookiePairs([], res.setCookies);
  if (fresh.length) {
    state.cookies = fresh;
    await saveState(state, stateFile);
    const cookieHeader = fresh.join('; ');
    const user = await fetchAccountInfo(cookieHeader, { group: 'default', caps: true, fetchImpl });
    return { authMode: 'app-fallback', cookieHeader, user };
  }

  const appCookie = await readAppCookieHeader(appCookiesFile);
  if (appCookie) {
    const user = await fetchAccountInfo(appCookie, { group: 'default', caps: true, fetchImpl });
    state.cookies = appCookie.split('; ').filter(Boolean);
    await saveState(state, stateFile);
    return { authMode: 'app-fallback', cookieHeader: appCookie, user };
  }

  return undefined;
}

/**
 * 4 级凭据解析链：独立会话 → 本机 God Agent 回退（仅未独立登录时） → 纯 API Key → 报错。
 */
export async function resolveAuthContext(state, {
  explicitApiKey = '',
  stateFile = STATE_FILE,
  fetchImpl = globalThis.fetch,
  forceRefresh = false,
  allowAppFallback = true,
  appCookiesFile = GA_COOKIES_FILE,
  keychainRead = keychainReadToken,
  keychainWrite = keychainWriteToken,
} = {}) {
  const hasStandalone = state.auth?.source === 'standalone';
  if (hasStandalone) {
    const standalone = await resolveStandaloneAuth(state, { stateFile, fetchImpl, forceRefresh });
    if (standalone) return standalone;
  } else if (allowAppFallback) {
    const fallback = await resolveAppFallbackAuth(state, {
      stateFile,
      fetchImpl,
      forceRefresh,
      appCookiesFile,
      keychainRead,
      keychainWrite,
    });
    if (fallback) return fallback;
  }

  const cleanKey = String(explicitApiKey ?? '').trim();
  if (cleanKey) {
    return { authMode: 'apikey', apiKey: cleanKey, cookieHeader: undefined, user: undefined };
  }

  if (hasStandalone) {
    throw new Error('gptgod 独立登录会话已失效，请在「设置 → God Agent」重新登录或填写 sk- API Key');
  }
  throw new Error('未登录 gptgod 账号且未配置 API Key：请在「设置 → God Agent」扫码/密码登录或填写 sk- API Key');
}

//#endregion

//#region 设备运行时令牌（gat-）与旧版 sk- key 兼容

/**
 * 拿到或创建一枚持久化 `sk-` key（仅当 `/user/device/token` 未部署时作为兼容回退）。
 */
export async function ensureApiKey(state, cookieHeader, config = {}, groupCode = 'default', {
  stateFile = STATE_FILE,
  fetchImpl = globalThis.fetch,
} = {}) {
  const explicit = String(typeof config.apiKey?.get === 'function' ? config.apiKey.get() : config.apiKey ?? '').trim();
  if (explicit && groupCode === 'default') return explicit;

  state.apiKeys = state.apiKeys ?? {};
  if (state.apiKeys[groupCode]?.key) return state.apiKeys[groupCode].key;
  if (groupCode === 'default' && state.apiKey) return state.apiKey;

  const title = groupCode === 'default' ? API_KEY_TITLE : `${API_KEY_TITLE} · ${groupCode}`;
  const listRes = await gptgodRequest('/user/api/list', {
    method: 'POST',
    json: {},
    cookieHeader,
    fetchImpl,
  }).catch(() => undefined);
  const rows = listRes?.body?.code === 0 ? (listRes.body.data?.rows ?? listRes.body.data ?? []) : [];
  const stale = Array.isArray(rows)
    ? rows.find((row) => row?.title === title && (!row.group_code || row.group_code === groupCode))
    : undefined;
  if (stale?.id != null) {
    await gptgodRequest('/user/api/delete', {
      method: 'POST',
      json: { id: stale.id },
      cookieHeader,
      fetchImpl,
    }).catch(() => {});
  }

  const createRes = await gptgodRequest('/user/api/create', {
    method: 'POST',
    json: { title, group_code: groupCode },
    cookieHeader,
    fetchImpl,
  });
  if (!createRes.ok || createRes.body?.code !== 0) {
    throw formatApiError(createRes, `创建 gptgod API Key（分组 ${groupCode}）失败`);
  }
  const data = createRes.body.data ?? {};
  const secret = SECRET_KEYS.map((k) => data[k]).find((v) => typeof v === 'string' && v.startsWith('sk-'));
  if (!secret) {
    throw new Error(`创建成功但未识别密钥字段（keys: ${Object.keys(data).join(',')}）`);
  }
  state.apiKeys[groupCode] = { key: secret, id: data.id };
  if (groupCode === 'default') {
    state.apiKey = secret;
    state.apiKeyId = data.id;
  }
  await saveState(state, stateFile);
  return secret;
}

/**
 * 设备运行时令牌（`gat-…`）管理器：按分组签发与缓存（提前 1 小时自动续期），并发去重。
 */
export function createRuntimeTokenManager({
  fetchImpl = globalThis.fetch,
  stateFile = STATE_FILE,
  appCookiesFile = GA_COOKIES_FILE,
  keychainRead = keychainReadToken,
  keychainWrite = keychainWriteToken,
} = {}) {
  const cache = new Map();
  const inFlight = new Map();

  const clear = () => {
    cache.clear();
    inFlight.clear();
  };

  const issueOnce = async (state, groupCode, cookieHeader, sf) => {
    const hadDeviceId = Boolean(state.deviceId);
    const deviceId = ensureDeviceId(state);
    if (!hadDeviceId) await saveState(state, sf);

    return gptgodRequest('/user/device/token', {
      method: 'POST',
      json: {
        device_id: deviceId,
        group_code: groupCode,
        platform: platformTag(),
      },
      cookieHeader,
      fetchImpl,
    });
  };

  const resolveGroupToken = async (state, {
    groupCode = 'default',
    explicitApiKey = '',
    authCtx,
    stateFile: overrideStateFile,
  } = {}) => {
    const sf = overrideStateFile ?? stateFile;
    const keyOverride = String(explicitApiKey ?? '').trim();
    if (groupCode === 'default' && keyOverride) return keyOverride;

    const hit = cache.get(groupCode);
    if (hit && hit.expiresAt - Date.now() > TOKEN_RENEW_BUFFER_MS) {
      return hit.token;
    }

    if (inFlight.has(groupCode)) return inFlight.get(groupCode);

    const task = (async () => {
      let ctx = authCtx ?? await resolveAuthContext(state, {
        explicitApiKey: keyOverride,
        stateFile: sf,
        fetchImpl,
        appCookiesFile,
        keychainRead,
        keychainWrite,
      });

      if (ctx.authMode === 'apikey') {
        return groupCode === 'default' ? ctx.apiKey : state.apiKeys?.[groupCode]?.key;
      }

      let res = await issueOnce(state, groupCode, ctx.cookieHeader, sf);
      if (res.status === 401 || res.body?.code === -4) {
        ctx = await resolveAuthContext(state, {
          explicitApiKey: keyOverride,
          stateFile: sf,
          fetchImpl,
          forceRefresh: true,
          appCookiesFile,
          keychainRead,
          keychainWrite,
        });
        if (ctx.authMode === 'apikey') {
          return groupCode === 'default' ? ctx.apiKey : state.apiKeys?.[groupCode]?.key;
        }
        res = await issueOnce(state, groupCode, ctx.cookieHeader, sf);
      }

      if (isNotDeployed(res)) {
        return ensureApiKey(state, ctx.cookieHeader, { apiKey: keyOverride }, groupCode, {
          stateFile: sf,
          fetchImpl,
        });
      }

      if (!res.ok || res.body?.code !== 0 || !res.body.data?.token) {
        throw formatApiError(res, `签发分组 ${groupCode} 设备令牌失败`);
      }

      const token = String(res.body.data.token);
      const expiresInSec = Math.max(300, Number(res.body.data.expires_in) || 43200);
      cache.set(groupCode, {
        token,
        expiresAt: Date.now() + expiresInSec * 1000,
      });
      return token;
    })().finally(() => {
      inFlight.delete(groupCode);
    });

    inFlight.set(groupCode, task);
    return task;
  };

  const revokeAll = async (cookieHeader) => {
    const tokens = [...cache.values()].map((entry) => entry.token).filter((t) => typeof t === 'string' && t.startsWith('gat-'));
    clear();
    if (!cookieHeader || !tokens.length) return;
    await Promise.all(tokens.map((token) => gptgodRequest('/user/device/token/revoke', {
      method: 'POST',
      json: { token },
      cookieHeader,
      timeoutMs: 8000,
      fetchImpl,
    }).catch(() => {})));
  };

  /** 同步快照：groupCode → { token, expiresAt }（拷贝，供平铺路由在请求时同步取令牌）。 */
  const snapshot = () => new Map(cache);

  return { clear, resolveGroupToken, revokeAll, snapshot };
}

//#endregion

//#region 模型能力聚合与模态过滤

function triStateBool(value) {
  if (value === true || value === 1) return true;
  if (value === false || value === -1) return false;
  return undefined;
}

function normalizeCapRecord(cap = {}, modelRow = {}) {
  const openai = cap?.by_format?.openai ?? {};
  const claude = cap?.by_format?.claude ?? {};
  return {
    contextWindow: cap.context_window || modelRow.max || undefined,
    maxOutputTokens: cap.max_output_tokens || openai.max_output_tokens || claude.max_output_tokens || undefined,
    reasoning: triStateBool(openai.reasoning) ?? triStateBool(cap.reasoning) ?? triStateBool(claude.reasoning),
    vision: triStateBool(openai.vision) ?? triStateBool(cap.vision) ?? triStateBool(claude.vision),
    formats: String(cap.formats ?? ''),
    preferredFormat: cap.preferred_format ?? undefined,
    openaiStatus: openai.status ?? (cap.status === 'error' || cap.status === 'failed' ? cap.status : undefined),
    claudeStatus: claude.status ?? undefined,
    func: Array.isArray(modelRow.func) ? modelRow.func : undefined,
    hiddenInSelect: Boolean(modelRow.hiddenInSelect),
    deprecated: Boolean(modelRow.deprecated),
  };
}

/**
 * 聚合模型能力元数据（优先分组 caps → 账户信息 models → 本地 cap-cache 兜底）。
 */
export function buildModelCatalogMeta({ allGroups = [], user, localCapFallback } = {}) {
  const userModels = new Map();
  for (const row of user?.models ?? []) {
    if (!row?.model) continue;
    userModels.set(row.model, row);
  }

  const byGroup = new Map();
  for (const group of allGroups) {
    if (!group?.code) continue;
    const gMap = new Map();
    for (const [modelId, cap] of Object.entries(group.caps ?? {})) {
      gMap.set(modelId, normalizeCapRecord(cap, userModels.get(modelId)));
    }
    byGroup.set(group.code, gMap);
  }

  const getMeta = (modelId, groupCode = 'default') => {
    const groupCap = byGroup.get(groupCode)?.get(modelId);
    const uRow = userModels.get(modelId);
    const uCap = uRow ? normalizeCapRecord(uRow.cap ?? {}, uRow) : undefined;
    const localCap = localCapFallback?.get?.(modelId);

    const base = groupCap ?? uCap ?? localCap ?? {};
    return {
      contextWindow: groupCap?.contextWindow ?? uCap?.contextWindow ?? localCap?.contextWindow,
      maxOutputTokens: groupCap?.maxOutputTokens ?? uCap?.maxOutputTokens ?? localCap?.maxOutputTokens,
      reasoning: groupCap?.reasoning ?? uCap?.reasoning ?? localCap?.reasoning,
      vision: groupCap?.vision ?? uCap?.vision ?? localCap?.vision,
      formats: groupCap?.formats || uCap?.formats || localCap?.formats || '',
      preferredFormat: groupCap?.preferredFormat ?? uCap?.preferredFormat,
      openaiStatus: groupCap?.openaiStatus ?? uCap?.openaiStatus ?? localCap?.openaiStatus,
      claudeStatus: groupCap?.claudeStatus ?? uCap?.claudeStatus,
      func: uRow?.func ?? base.func,
      hiddenInSelect: Boolean(uRow?.hiddenInSelect),
      deprecated: Boolean(uRow?.deprecated),
    };
  };

  return { getMeta, byGroup, userModels };
}

/**
 * 判断模型是否为文本/多模态对话模型（与 God Agent 前端 `S(e)` 逻辑一致）。
 */
export function isChatModel(id, meta = {}) {
  if (!id || typeof id !== 'string') return false;
  const func = Array.isArray(meta.func) ? meta.func : [];
  if (func.length) {
    if (func.includes('视频')) return false;
    if (func.some((f) => f === '音乐' || f === '语音对话' || f === '语音')) return false;
    if (func.includes('绘图') && !func.includes('识图')) return false;
  }
  return !NON_CHAT_RE.test(id);
}

/** 兼容旧调用：读取本机 cap-cache.json（可选兜底，文件不存在时静默返回空 Map）。 */
export async function loadCapIndex(capCacheFile = GA_CAP_CACHE) {
  try {
    const raw = JSON.parse(await readFile(capCacheFile, 'utf8'));
    const index = new Map();
    for (const group of Object.values(raw?.doc?.groups ?? {})) {
      for (const [modelId, cap] of Object.entries(group?.caps ?? {})) {
        const openai = cap?.by_format?.openai ?? {};
        const prev = index.get(modelId);
        const entry = {
          contextWindow: cap.context_window || prev?.contextWindow,
          maxOutputTokens: cap.max_output_tokens || openai.max_output_tokens || prev?.maxOutputTokens,
          reasoning: triStateBool(openai.reasoning) ?? triStateBool(cap.reasoning) ?? prev?.reasoning,
          vision: triStateBool(openai.vision) ?? triStateBool(cap.vision) ?? prev?.vision,
          formats: String(cap.formats ?? prev?.formats ?? ''),
          openaiStatus: openai.status ?? prev?.openaiStatus,
        };
        if (prev?.openaiStatus === 'ok' && entry.openaiStatus !== 'ok') {
          entry.openaiStatus = 'ok';
        }
        index.set(modelId, entry);
      }
    }
    return index;
  } catch {
    return new Map();
  }
}

//#endregion
