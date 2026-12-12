// 重载安全 + route 身份测试（完全离线）：stub globalThis.fetch，强制走真实的注册路径。
// lib/index.js 会导入 DSH 宿主提供的包；解析不到时回退到 test-reload.stubs.mjs（见该文件说明）。
import { mkdtemp, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const HOST_PACKAGE_RE = /^@(deepseek-ai\/dsh-llm(-pi-ai)?|earendil-works\/pi-ai)(\/|$)/;
const STUB_URL = pathToFileURL(join(import.meta.dirname, 'test-reload.stubs.mjs')).href;
// 可选：GODAGENT_TEST_SCHEMASTER=<宿主 schemastery 的 lib/index.mjs> 时用真实包校验 Config schema。
// 桩只保证流程能跑通；方法名以真实包为准（z.record 曾在桩里通过、在宿主里报 not a function）。
const REAL_SCHEMA_URL = process.env.GODAGENT_TEST_SCHEMASTER
  ? pathToFileURL(resolve(process.env.GODAGENT_TEST_SCHEMASTER)).href : '';
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier === '@deepseek-ai/schemastery') {
        return { url: REAL_SCHEMA_URL || STUB_URL, format: 'module', shortCircuit: true };
      }
      if (HOST_PACKAGE_RE.test(specifier)) return { url: STUB_URL, format: 'module', shortCircuit: true };
      throw error;
    }
  },
});

const home = await mkdtemp(join(tmpdir(), 'godagent-reload-'));
process.env.HOME = process.env.USERPROFILE = home;
const { Config, apply } = await import('./lib/index.js');
const { saveState, ROUTES } = await import('./lib/auth-core.js');

const json = (data) => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
let groupsCalls = 0;
let newGroupAvailable = false;
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes('/god-agent/groups')) {
    groupsCalls++;
    return json({ code: 0, data: [
      { code: 'default', name: '默认分组', multiplier: 1, models: ['*'], is_default: true },
      { code: 'cc-cheap', name: '青春版', multiplier: 0.4, models: ['claude-opus-4-6'] },
      ...(newGroupAvailable ? [{ code: 'codex-cheap', models: ['gpt-5.4'] }] : []),
    ] });
  }
  if (u.includes('/device/token')) return json({ code: 0, data: { token: 'gat-test', expires_in: 43200 } });
  if (u.includes('/v1/models')) return json({ object: 'list', data: [{ id: 'claude-haiku-4-5-20251001' }] });
  return json({ code: 0, data: {} });
};

const live = new Set();
let liveAdapter;
let releases = [];
const makeCtx = (routes) => ({
  fiber: { entry: { options: { id: 'dsh-connect-godagent' } } },
  logger: { info(){}, warn(){}, debug(){}, error(){} },
  effect: (setup, label) => { const d = setup(); releases.push({ label, d }); return d; },
  on: (event) => { if (event === 'dispose') return () => {}; throw new Error(`unexpected ctx.on(${event})`); },
  inject: (_, setup) => {
    if (!routes) return;
    setup({
      effect: (fn, label) => releases.push({ label, d: fn() }),
      webServer: { register: ({ path, handler }) => {
        routes.set(path, handler);
        return () => routes.delete(path);
      } },
    });
  },
  llm: {
    registerAdapter: (providers, adapter) => {
      liveAdapter = adapter;
      for (const p of providers) {
        if (live.has(p)) { const e = new Error(`an adapter for provider "${p}" is already registered`); e.code='DUPLICATE_ADAPTER'; throw e; }
        // 真实 PiAiAdapter 用 profiles 表当身份表：注册一个没有 profile 的 provider，
        // 模型选择器就会报 `pi-ai adapter does not own provider "<id>"`。
        if (adapter && typeof adapter.profiles === 'function' && !adapter.profiles().has(p)) {
          const e = new Error(`pi-ai adapter does not own provider "${p}"`); e.code='NO_ADAPTER'; throw e;
        }
        live.add(p);
      }
      return () => { for (const p of providers) live.delete(p); };
    },
    registerConfigurableProviders: () => () => {},
    registerModelDiscovery: () => () => {},
  },
});

let failed = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`  ✓ ${label}`);
  else { failed += 1; console.log(`  ✗ ${label} ${extra}`); }
};
const unload = async () => {
  for (const { d } of releases.splice(0).reverse()) { try { await d?.(); } catch {} }
};

await saveState({ apiKeys: {
  'cc-cheap': { key: 'sk-test-cc' },
  'codex-cheap': { key: 'sk-test-codex' },
} });

// ── 用例 1：default 分组关闭时，不能注册没有 profile 的 "godagent" route ──
console.log('case 1 · defaultGroup=false, enabledGroups=[cc-cheap]');
const noDefault = Config({ enabled: true, defaultGroup: false, enabledGroups: ['cc-cheap'], apiKey: 'sk-test-offline' });
await apply(makeCtx(), noDefault);
console.log('  registered =', [...live]);
ok(!live.has('godagent'), '未注册没有 profile 的 godagent');
ok(live.has('godagent:cc-cheap'), '注册了 godagent:cc-cheap');
await unload();
const filtered = Config({ enabled: true, defaultGroup: false, enabledGroups: ['cc-cheap'], enabledModelsByGroup: { 'cc-cheap': [] }, apiKey: 'sk-test-offline' });
await apply(makeCtx(), filtered);
ok(live.has('godagent:cc-cheap'), '空模型选择仍注册分组 provider');
ok(liveAdapter.profiles().get('godagent:cc-cheap')?.piProvider?.models?.length === 0, '按组空白名单过滤该组全部模型');
await unload();
const selected = Config({ enabled: true, defaultGroup: false, enabledGroups: ['cc-cheap'], enabledModelsByGroup: { 'cc-cheap': ['claude-opus-4-6'] }, apiKey: 'sk-test-offline' });
await apply(makeCtx(), selected);
ok(liveAdapter.profiles().get('godagent:cc-cheap')?.piProvider?.models?.length === 1, '按组白名单保留指定模型');
await unload();
if (liveAdapter.constructor.isTestStub) {
  console.log('  （宿主适配器为桩，跳过图片请求目标断言）');
} else {
  const target = liveAdapter.imageRequestTarget('godagent:cc-cheap', 'claude-opus-4-6', { width: 640, height: 480 });
  ok(target.width === 640 && target.height === 480 && Number.isSafeInteger(target.maxImageBytes) && target.maxImageBytes > 0,
    '有效原图得到有效的请求尺寸和字节预算', JSON.stringify(target));
}
await unload();
ok(live.size === 0, '卸载后无残留', `left=${[...live]}`);

// ── 用例 2：重载不再报 already registered ──
console.log('case 2 · reload safety, defaultGroup=true + cc-cheap');
const withDefault = Config({ enabled: true, defaultGroup: true, enabledGroups: ['cc-cheap'], apiKey: 'sk-test-offline' });
await apply(makeCtx(), withDefault);
ok(live.has('godagent') && live.has('godagent:cc-cheap'), '两个 route 都在', `got=${[...live]}`);
await unload();
ok(live.size === 0, '卸载后无残留', `left=${[...live]}`);
try {
  await apply(makeCtx(), withDefault);   // 同一模块实例再次 apply，模拟 DSH 重载
  ok(true, '重新 apply 不抛 already registered');
} catch (error) {
  ok(false, '重新 apply 不抛 already registered', error.message);
}
await unload();
ok(live.size === 0, '二次卸载后无残留', `left=${[...live]}`);

// ── 用例 3：所有分组关闭时不注册任何 route（否则同样报 does not own provider）──
console.log('case 3 · 全部分组关闭');
const none = Config({ enabled: true, defaultGroup: false, enabledGroups: [], apiKey: 'sk-test-offline' });
await apply(makeCtx(), none);
ok(live.size === 0, '未注册任何 route', `got=${[...live]}`);
await unload();

console.log('case 4 · 保存群组选择时绕过仍有效的旧缓存');
const routes = new Map();
  const selection = Config({ enabled: true, defaultGroup: false, enabledGroups: ['cc-cheap'], apiKey: 'sk-test-offline' });
await apply(makeCtx(routes), selection);
const callsBeforeSave = groupsCalls;
selection.enabledGroups = ['codex-cheap'];
newGroupAvailable = true;
let payload;
await routes.get(ROUTES.refresh)({ method: 'POST', headers: { host: 'localhost' } }, {
  writeHead() {}, end(text) { payload = JSON.parse(text); },
});
ok(groupsCalls === callsBeforeSave + 1, '保存后重新拉取分组清单');
ok(payload?.ok && live.has('godagent:codex-cheap'), '注册新分组', `got=${[...live]}`);
ok(!live.has('godagent:cc-cheap'), '注销取消勾选的分组');
await unload();

await rm(home, { recursive: true, force: true });
console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);
