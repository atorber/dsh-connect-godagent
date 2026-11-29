/**
 * 独立鉴权、QR 编码器、设备令牌与模型目录元数据的单测。
 * 用法：node test-auth.mjs
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildModelCatalogMeta,
  createQrLoginManager,
  createRuntimeTokenManager,
  isChatModel,
  loadGroups,
  loadState,
  loginWithPassword,
  logoutStandalone,
  md5Hex,
  resolveAuthContext,
  saveState,
} from './lib/auth-core.js';
import { encodeQrMatrix, encodeQrSvg } from './lib/qr.js';

let passed = 0;
let failed = 0;
const ok = (cond, label) => {
  if (cond) {
    passed++;
  } else {
    failed++;
    console.error('  ✗', label);
  }
};

const makeJsonResponse = (body, { status = 200, setCookies = [] } = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: {
    getSetCookie: () => setCookies,
  },
  json: async () => body,
});

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-godagent-auth-test-'));

try {
  console.log('== QR 编码器 ==');
  {
    const url = 'https://gptgod.online/qr?c=A7KD93MP';
    const matrix = encodeQrMatrix(url);
    const svg = encodeQrSvg(url, { margin: 2 });
    ok(matrix.length === 29 && matrix[0].length === 29, '35 字节 URL 生成 Version 3 (29×29) 矩阵');
    ok(matrix[0][0] && matrix[0][6] && matrix[6][0] && matrix[6][6] && !matrix[1][1] && matrix[3][3], '左上 Finder 7×7 结构正确');
    ok(matrix[21][8] === true, 'Version 3 固定 Dark Module (4*3+9, 8) 为深色');
    ok(svg.modules === 29 && svg.margin === 2 && svg.size === 33, 'SVG 含安静区 size=33');
    ok(svg.path.startsWith('M') && svg.path.includes('h') && svg.path.includes('v1h-'), 'SVG path 格式合法');

    if (process.platform === 'darwin') {
      const swiftCode = `
import Foundation
import CoreGraphics
import Vision

let matrix = try JSONSerialization.jsonObject(with: Data(${JSON.stringify(JSON.stringify(matrix))}.utf8)) as! [[Bool]]
let n = matrix.count
let qz = 4
let scale = 8
let dim = (n + qz * 2) * scale
var pixels = [UInt8](repeating: 255, count: dim * dim)
for r in 0..<n {
    for c in 0..<n where matrix[r][c] {
        let y0 = (r + qz) * scale
        let x0 = (c + qz) * scale
        for dy in 0..<scale {
            for dx in 0..<scale {
                pixels[(y0 + dy) * dim + (x0 + dx)] = 0
            }
        }
    }
}
let cs = CGColorSpaceCreateDeviceGray()
let provider = CGDataProvider(data: Data(pixels) as CFData)!
let cg = CGImage(width: dim, height: dim, bitsPerComponent: 8, bitsPerPixel: 8, bytesPerRow: dim, space: cs, bitmapInfo: CGBitmapInfo(rawValue: 0), provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)!
let req = VNDetectBarcodesRequest()
req.symbologies = [.qr]
let handler = VNImageRequestHandler(cgImage: cg, options: [:])
try handler.perform([req])
let payloads = (req.results ?? []).compactMap { $0.payloadStringValue }
print(payloads.joined(separator: "\\n"))
`;
      const decoded = execFileSync('swift', ['-e', swiftCode], { encoding: 'utf8', timeout: 30000 }).trim();
      ok(decoded === url, `macOS Vision 实测解码结果精确等于原 URL（${decoded}）`);
    } else {
      console.log('  (非 macOS 环境，跳过 Vision 原生扫码子项)');
    }
  }

  console.log('== MD5 标准向量 ==');
  ok(md5Hex('') === 'd41d8cd98f00b204e9800998ecf8427e', 'md5Hex("") 匹配 RFC 1321');
  ok(md5Hex('abc') === '900150983cd24fb0d6963f7d28e17f72', 'md5Hex("abc") 匹配 RFC 1321');

  console.log('== 邮箱密码独立登录与 refresh_token 轮换（不写 Keychain） ==');
  {
    const stateFile = path.join(tmpRoot, 'pw-state.json');
    let keychainWrites = 0;
    const calls = [];
    let cookieVersion = 1;

    const mockFetch = async (url, init = {}) => {
      const u = new URL(url);
      const body = init.body ? JSON.parse(init.body) : {};
      calls.push({ path: u.pathname, body, cookie: init.headers?.Cookie });

      if (u.pathname === '/api/user/login') {
        ok(body.password === md5Hex('s3cr3t'), '登录提交 MD5 密码而非明文');
        return makeJsonResponse({ code: 0, data: { ok: true } }, {
          setCookies: ['EGG_SESS=sess-v1; Path=/; HttpOnly', 'EGG_SESS.sig=sig-v1; Path=/'],
        });
      }
      if (u.pathname === '/api/user/app-refresh-token') {
        return makeJsonResponse({ code: 0, data: { refresh_token: 'rt-v1' } });
      }
      if (u.pathname === '/api/god-agent/info') {
        if (init.headers?.Cookie === 'EGG_SESS=sess-expired; EGG_SESS.sig=sig-v1') {
          return makeJsonResponse({ code: -4, msg: '尚未登陆' }, { status: 401 });
        }
        return makeJsonResponse({
          code: 0,
          data: {
            uid: 1001,
            email: 'u@example.com',
            tokens: 88.5,
            models: [{ model: 'gpt-5', func: ['对话'], max: 128000 }],
          },
        });
      }
      if (u.pathname === '/api/user/logins/describe') {
        return makeJsonResponse({ code: 0, data: { ok: true } });
      }
      if (u.pathname === '/api/user/app-refresh-login') {
        ok(body.refresh_token === 'rt-v1', '使用持久化 refresh_token 刷新会话');
        cookieVersion += 1;
        return makeJsonResponse({ code: 0, data: { refresh_token: `rt-v${cookieVersion}` } }, {
          setCookies: [`EGG_SESS=sess-v${cookieVersion}; Path=/`, `EGG_SESS.sig=sig-v${cookieVersion}; Path=/`],
        });
      }
      return makeJsonResponse({ code: -3, msg: 'not found' }, { status: 404 });
    };

    const state = await loginWithPasswordState();
    async function loginWithPasswordState() {
      const s = await loadState(stateFile);
      const out = await loginWithPassword(s, {
        email: ' u@example.com ',
        password: 's3cr3t',
        stateFile,
        fetchImpl: mockFetch,
      });
      ok(out.authMode === 'standalone' && out.user.uid === 1001, '返回独立登录上下文');
      return s;
    }

    const saved = await loadState(stateFile);
    ok(saved.auth?.source === 'standalone' && saved.auth?.refreshToken === 'rt-v1', 'state.auth 持久化独立 refreshToken');
    ok(!saved.auth?.passwordMd5, '拿到 refreshToken 后不保存 passwordMd5');
    ok(keychainWrites === 0, '独立登录绝不写入 Keychain');

    // 模拟 Cookie 失效后触发单次轮换
    state.auth.cookies = ['EGG_SESS=sess-expired; EGG_SESS.sig=sig-v1'];
    const renewed = await resolveAuthContext(state, {
      stateFile,
      fetchImpl: mockFetch,
      keychainWrite: async () => { keychainWrites++; },
    });
    ok(renewed.authMode === 'standalone' && renewed.cookieHeader.includes('sess-v2'), '独立 refresh_token 轮换新 Cookie 成功');
    ok(state.auth.refreshToken === 'rt-v2' && keychainWrites === 0, '轮换后的 refreshToken 落盘 state.json 且不碰 Keychain');
  }

  console.log('== 扫码 / 网页短码登录状态流转与 secret 隔离 ==');
  {
    const stateFile = path.join(tmpRoot, 'qr-state.json');
    let pollStep = 0;
    const mockFetch = async (url, init = {}) => {
      const u = new URL(url);
      const body = init.body ? JSON.parse(init.body) : {};
      if (u.pathname === '/api/user/qr-auth/create') {
        return makeJsonResponse({ code: 0, data: { code: 'A7KD93MP', secret: 'top-secret-xyz', expires_in: 180 } });
      }
      if (u.pathname === '/api/user/qr-auth/poll') {
        ok(body.code === 'A7KD93MP' && body.secret === 'top-secret-xyz', '服务端内存透传 secret 参与轮询');
        pollStep += 1;
        if (pollStep === 1) return makeJsonResponse({ code: 0, data: { status: 'pending' } });
        if (pollStep === 2) return makeJsonResponse({ code: 0, data: { status: 'scanned' } });
        return makeJsonResponse({ code: 0, data: { status: 'approved', token: 'one-time-qr-tok' } });
      }
      if (u.pathname === '/api/user/app-token-login') {
        ok(body.token === 'one-time-qr-tok', '用一次性 token 换会话 Cookie');
        return makeJsonResponse({ code: 0, data: { email: 'qr@example.com' } }, {
          setCookies: ['EGG_SESS=qr-sess; Path=/', 'EGG_SESS.sig=qr-sig; Path=/'],
        });
      }
      if (u.pathname === '/api/user/app-refresh-token') {
        return makeJsonResponse({ code: 0, data: { refresh_token: 'qr-rt-1' } });
      }
      if (u.pathname === '/api/god-agent/info') {
        return makeJsonResponse({ code: 0, data: { uid: 2002, email: 'qr@example.com', tokens: 42 } });
      }
      if (u.pathname === '/api/user/logins/describe') {
        return makeJsonResponse({ code: 0, data: { ok: true } });
      }
      return makeJsonResponse({ code: -3 }, { status: 404 });
    };

    const mgr = createQrLoginManager({ fetchImpl: mockFetch });
    const started = await mgr.start();
    ok(!('secret' in started), 'start() 返回体绝不泄露 secret');
    ok(started.displayCode === 'A7KD-93MP' && started.url === 'https://gptgod.online/qr?c=A7KD93MP', '生成短码与授权链接');
    ok(started.qr.size === 33 && started.qr.path.length > 100, '生成内联 QR SVG path');

    const state = {};
    const p1 = await mgr.poll(state, started.loginId, { stateFile });
    const p2 = await mgr.poll(state, started.loginId, { stateFile });
    const p3 = await mgr.poll(state, started.loginId, { stateFile });
    ok(p1.status === 'pending' && p2.status === 'scanned' && p3.status === 'approved', '状态机 pending → scanned → approved 完整流转');
    ok(state.auth?.source === 'standalone' && state.auth?.refreshToken === 'qr-rt-1' && state.auth?.uid === 2002, 'approved 后落盘独立登录态');
    const p4 = await mgr.poll(state, started.loginId, { stateFile });
    ok(p4.status === 'expired', 'approved 后清理内存会话，重复 poll 返回 expired');
  }

  console.log('== 设备运行时令牌（gat-）缓存、401 自动刷新与退出吊销 ==');
  {
    const stateFile = path.join(tmpRoot, 'token-state.json');
    const state = {
      auth: {
        source: 'standalone',
        uid: 3003,
        email: 'tok@example.com',
        cookies: ['EGG_SESS=old-s; EGG_SESS.sig=old-sig'],
        refreshToken: 'rt-old',
      },
    };
    await saveState(state, stateFile);

    let deviceTokenIssueCount = 0;
    const revokedTokens = [];
    let loggedOut = false;

    const mockFetch = async (url, init = {}) => {
      const u = new URL(url);
      const body = init.body ? JSON.parse(init.body) : {};
      if (u.pathname === '/api/god-agent/info') {
        return makeJsonResponse({ code: 0, data: { uid: 3003, email: 'tok@example.com', tokens: 10 } });
      }
      if (u.pathname === '/api/user/app-refresh-login') {
        return makeJsonResponse({ code: 0, data: { refresh_token: 'rt-new' } }, {
          setCookies: ['EGG_SESS=new-s; EGG_SESS.sig=new-sig'],
        });
      }
      if (u.pathname === '/api/user/device/token') {
        deviceTokenIssueCount += 1;
        if (init.headers?.Cookie?.includes('old-s')) {
          return makeJsonResponse({ code: -4, msg: 'expired' }, { status: 401 });
        }
        return makeJsonResponse({ code: 0, data: { token: `gat-grp-${body.group_code}`, expires_in: 43200 } });
      }
      if (u.pathname === '/api/user/device/token/revoke') {
        revokedTokens.push(body.token);
        return makeJsonResponse({ code: 0, data: { ok: true } });
      }
      if (u.pathname === '/api/user/logout') {
        loggedOut = true;
        return makeJsonResponse({ code: 0, data: { ok: true } });
      }
      return makeJsonResponse({ code: -3 }, { status: 404 });
    };

    const tm = createRuntimeTokenManager({ fetchImpl: mockFetch, stateFile });
    const t1 = await tm.resolveGroupToken(state, { groupCode: 'codex' });
    ok(t1 === 'gat-grp-codex' && deviceTokenIssueCount === 2, '401 后强制刷新独立会话并重试签发 gat- 令牌');
    const t2 = await tm.resolveGroupToken(state, { groupCode: 'codex' });
    ok(t2 === 'gat-grp-codex' && deviceTokenIssueCount === 2, '12h 缓存期内直接复用 gat- 令牌，不重复请求');

    await logoutStandalone(state, { stateFile, fetchImpl: mockFetch, tokenManager: tm });
    ok(revokedTokens.includes('gat-grp-codex') && loggedOut, '退出登录吊销内存中的 gat- 令牌并通知服务端 logout');
    ok(!state.auth, '退出登录清理 state.auth');
  }

  console.log('== 本机 App 回退与纯 sk- API Key 免登录模式 ==');
  {
    const stateFile = path.join(tmpRoot, 'fallback-state.json');
    const appCookieFile = path.join(tmpRoot, 'app.cookies');
    await fs.writeFile(appCookieFile, JSON.stringify([{ raw_cookie: 'EGG_SESS=app-c; Path=/' }]));
    let kcWritten = '';

    const mockFetch = async (url, init = {}) => {
      const u = new URL(url);
      if (u.pathname === '/api/god-agent/info' && init.headers?.Cookie?.includes('app-c')) {
        return makeJsonResponse({ code: 0, data: { uid: 4004, email: 'app@example.com', tokens: 99 } });
      }
      if (u.pathname === '/api/user/app-refresh-login') {
        return makeJsonResponse({ code: 0, data: { refresh_token: 'kc-rt-2' } }, {
          setCookies: ['EGG_SESS=kc-sess; Path=/'],
        });
      }
      if (u.pathname === '/api/god-agent/info' && init.headers?.Cookie?.includes('kc-sess')) {
        return makeJsonResponse({ code: 0, data: { uid: 4004, email: 'app@example.com', tokens: 99 } });
      }
      return makeJsonResponse({ code: -4 }, { status: 401 });
    };

    const s = {};
    const fb = await resolveAuthContext(s, {
      stateFile,
      fetchImpl: mockFetch,
      appCookiesFile: appCookieFile,
      keychainRead: async () => ({ token: 'kc-rt-1', email: 'app@example.com' }),
      keychainWrite: async (tok) => { kcWritten = tok; },
    });
    ok(fb.authMode === 'app-fallback' && fb.user.uid === 4004, '未独立登录时自动回退读取本机 App cookies');

    // cookie 失效时回退 Keychain 并写回轮换 token
    await fs.rm(appCookieFile);
    const s2 = {};
    const fb2 = await resolveAuthContext(s2, {
      stateFile,
      fetchImpl: mockFetch,
      appCookiesFile: appCookieFile,
      keychainRead: async () => ({ token: 'kc-rt-1', email: 'app@example.com' }),
      keychainWrite: async (tok) => { kcWritten = tok; },
    });
    ok(fb2.authMode === 'app-fallback' && kcWritten === 'kc-rt-2', 'App 回退走 Keychain 轮换时写回新 token');

    // 无任何登录凭据 + 提供 sk- key → 纯 API Key 模式
    const apiCtx = await resolveAuthContext({}, {
      explicitApiKey: 'sk-pure-key-1234',
      stateFile,
      fetchImpl: mockFetch,
      appCookiesFile: path.join(tmpRoot, 'missing.cookies'),
      keychainRead: async () => ({}),
    });
    ok(apiCtx.authMode === 'apikey' && apiCtx.apiKey === 'sk-pure-key-1234', '纯 API Key 模式免登录生效');

    let threw = false;
    try {
      await resolveAuthContext({}, {
        stateFile,
        fetchImpl: mockFetch,
        appCookiesFile: path.join(tmpRoot, 'missing.cookies'),
        keychainRead: async () => ({}),
      });
    } catch {
      threw = true;
    }
    ok(threw, '无登录且无 API Key 时抛出明确引导错误');
  }

  console.log('== groups?caps=1 能力聚合与 func 模态过滤 ==');
  {
    const stateFile = path.join(tmpRoot, 'groups-state.json');
    // 旧缓存无 withCaps 标记，应自动触发重拉
    const legacyState = {
      groupsCache: {
        at: Date.now(),
        groups: [{ code: 'default', name: 'Old', multiplier: 1, models: ['*'] }],
      },
    };
    let fetchedUrl = '';
    const groups = await loadGroups(legacyState, {
      stateFile,
      fetchImpl: async (url) => {
        fetchedUrl = String(url);
        return makeJsonResponse({
          code: 0,
          data: [
            {
              code: 'default',
              name: '默认分组',
              multiplier: 1,
              models: ['*'],
              caps: {
                'claude-opus-4': {
                  context_window: 200000,
                  max_output_tokens: 64000,
                  by_format: { openai: { status: 'ok', reasoning: 1, vision: -1 } },
                },
              },
            },
          ],
        });
      },
    });
    ok(fetchedUrl.includes('caps=1') && groups.length === 1 && legacyState.groupsCache.withCaps === true, 'loadGroups 带 ?caps=1 刷新旧缓存');

    const catalogMeta = buildModelCatalogMeta({
      allGroups: groups,
      user: {
        models: [
          { model: 'sora-custom', func: ['视频'], max: 4096 },
          { model: 'custom-draw', func: ['绘图'], max: 4096 },
          { model: 'custom-vision-draw', func: ['绘图', '识图'], max: 128000 },
        ],
      },
    });
    const opMeta = catalogMeta.getMeta('claude-opus-4', 'default');
    ok(opMeta.contextWindow === 200000 && opMeta.reasoning === true && opMeta.vision === false, '正确解析 tri-state (1/-1) 能力值');
    ok(isChatModel('claude-opus-4', opMeta), '对话模型放行');
    ok(!isChatModel('sora-custom', catalogMeta.getMeta('sora-custom', 'default')), 'func=["视频"] 模型排除');
    ok(!isChatModel('custom-draw', catalogMeta.getMeta('custom-draw', 'default')), 'func=["绘图"] 纯生图模型排除');
    ok(isChatModel('custom-vision-draw', catalogMeta.getMeta('custom-vision-draw', 'default')), 'func=["绘图","识图"] 模型保留');
  }
} finally {
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
