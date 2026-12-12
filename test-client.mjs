/**
 * client.js 工厂与设置节注册的单测（Node 环境 mock 平台 ModuleLoader 与 react）。
 * 用法：node test-client.mjs
 */
import nodeFs from 'node:fs';
import vm from 'node:vm';

let passed = 0, failed = 0;
const ok = (cond, label) => { if (cond) { passed++; } else { failed++; console.error('  ✗', label); } };

// ---- mock react（够 hooks + createElement 即可）----
const element = (type, props, ...children) => ({ $$el: true, type, props: props ?? {}, children });
let hookStates = [], hookIndex = 0;
const pendingEffects = [];
const react = {
  createElement: element,
  useState: (init) => {
    const i = hookIndex++;
    hookStates[i] ??= (typeof init === 'function' ? init() : init);
    const set = (v) => { hookStates[i] = typeof v === 'function' ? v(hookStates[i]) : v; };
    return [hookStates[i], set];
  },
  useEffect: (fn) => { pendingEffects.push(fn); },
  useRef: (init) => { const i = hookIndex++; hookStates[i] ??= { current: init }; return hookStates[i]; },
  useMemo: (fn) => fn(),
  useCallback: (fn) => fn,
};
// mock fetch：固定分组目录
globalThis.fetch = async () => ({ ok: true, json: async () => ({ code: 0, data: [
  { code: 'default', name: '默认分组', multiplier: 1, model_count: 114 },
  { code: 'cc-cheap', name: 'ClaudeCode 青春版', multiplier: 0.4, model_count: 18, description: '0.4 倍率' },
  { code: 'codex', name: 'Codex', multiplier: 0.3, model_count: 12 },
] }) });

// ---- mock 平台 ModuleLoader ----
const registered = [];
let factoryRequire;
globalThis.window = {
  __ModuleLoader__: {
    load: ({ id, factory }) => {
      registered.push(id);
      const modules = { react, 'react/jsx-runtime': {}, 'react-dom': {} };
      factoryRequire = (name) => {
        if (!(name in modules)) throw new Error(`require 未 mock: ${name}`);
        return modules[name];
      };
      return factory(factoryRequire);
    },
  },
};

const source = nodeFs.readFileSync(new URL('./lib/client.js', import.meta.url), 'utf8');
vm.runInThisContext(source, { filename: 'lib/client.js' });

console.log('== 工厂 ==');
ok(registered.includes('@dsh-pro/dsh-connect-godagent'), 'ModuleLoader.load 以包名 @dsh-pro/dsh-connect-godagent 注册');
ok(typeof factoryRequire === 'function', 'factory 收到 require');

// ---- mock ctx：slots + configForms ----
const slotRegistrations = [];
const injectCalls = [];
const ctx = {
  get: (name) => (name === 'configForms' ? configForms : undefined),
  effect: (fn, label) => { fn(); },
  slots: {
    inject: (name, cb) => { injectCalls.push(name); const dispose = cb(); return dispose; },
    register: (spec, component) => { slotRegistrations.push({ spec, component }); return () => {}; },
  },
  logger: { info: () => {}, warn: () => {} },
};
const servedNamespaces = new Set(['dsh-connect-godagent']);
const scopeInstance = {
  snapshots: [{ status: 'ready', value: { enabled: true, apiKey: '', enabledGroups: ['cc-cheap'], enabledModelIds: [], refreshMinutes: 30 }, revision: 1 }],
  listeners: [],
  getSnapshot() { return this.snapshots.at(-1); },
  subscribe(fn) { this.listeners.push(fn); return () => {}; },
  async set(field, value) { this.snapshots.push({ ...this.snapshots.at(-1), value: { ...this.snapshots.at(-1).value, [field]: value } }); this.listeners.forEach((f) => f()); return true; },
};
const configForms = {
  describe() { return mirrorInstance; },
  whileServed(namespaces, register) { return register(servedNamespaces); },
  get() { return scopeInstance; },
};
const mirrorInstance = {
  snapshot: { status: 'ready', view: { namespaces: [{ ns: 'dsh-connect-godagent' }] }, error: null },
  listeners: [],
  ensureCalls: 0,
  getSnapshot() { return this.snapshot; },
  subscribe(fn) { this.listeners.push(fn); return () => {}; },
  async ensure() { this.ensureCalls++; },
};
ctx.configForms = configForms;

console.log('== apply：设置节注册 ==');
const exports1 = window.__ModuleLoader__ // 占位防 lint
const mod = (0, eval)('1') && undefined; // noop
const clientExports = (() => { // 重新加载拿 exports（工厂 return 值）
  const out = [];
  globalThis.window.__ModuleLoader__.load = ({ factory }) => out.push(factory(factoryRequire));
  vm.runInThisContext(source, { filename: 'lib/client.js' });
  return out[0];
})();

ok(typeof clientExports?.apply === 'function', '导出 apply');
ok(Array.isArray(clientExports?.inject) && clientExports.inject.includes('slots') && clientExports.inject.includes('configForms'), '导出 inject 含 slots 与 configForms');
ok(!clientExports.inject.includes('remote') && !clientExports.inject.includes('remote.settings'), 'inject 不再依赖 remote/remote.settings');
ok(clientExports?.name === 'dsh-connect-godagent', '导出 name');

clientExports.apply(ctx);

const section = slotRegistrations.find((r) => r.spec.name === 'settings.section');
const icon = slotRegistrations.find((r) => r.spec.name === 'settings.section.icon');
ok(!!section, '注册 settings.section');
ok(section?.spec?.id === 'dsh-connect-godagent', 'section id = 插件名（自有的 LIST slot key）');
ok(typeof section?.spec?.label === 'function', 'label 是函数');
ok(!!icon, '注册 settings.section.icon');
ok(injectCalls.includes('settings.section') && injectCalls.includes('settings.section.icon'), 'inject 了两个 slot 名');

console.log('== 组件渲染 ==');
hookStates = []; hookIndex = 0; pendingEffects.length = 0;
const injected = section.spec.inject();
ok(injected.settingsScope === scopeInstance, 'inject 注入 settingsScope');
ok(injected.settingsMirror === mirrorInstance, 'inject 注入 settingsMirror');
ok(injected.surface === 'settings', 'inject 注入 surface');
const render = () => { hookIndex = 0; pendingEffects.length = 0; return section.component({ ...injected, label: section.spec.label() }); };
let tree = render();
for (const fn of pendingEffects) fn();           // 触发 fetchGroups
await new Promise((r) => setImmediate(r));       // flush microtask，state 更新
tree = render();                                 // 二次渲染拿到已加载的分组列表
ok(tree?.$$el === true, '组件返回 React 元素');
ok(section.spec.label() === 'God Agent', 'label 文案');

// 深度遍历确认关键控件存在
let sawApiKeyInput = false, sawGroupCheckboxes = 0, sawSaveButton = false, sawTextarea = false;
(function walk(node) {
  if (!node || typeof node !== 'object') return;
  if (node.$$el) {
    if (node.type === 'input' && node.props?.placeholder?.includes('sk-')) sawApiKeyInput = true;
    if (node.type === 'input' && node.props?.type === 'checkbox') sawGroupCheckboxes++;
    if (node.type === 'button') sawSaveButton = true;
    if (node.type === 'textarea') sawTextarea = true;
    walk(node.children);
  } else if (Array.isArray(node)) node.forEach(walk);
})(tree);
ok(sawApiKeyInput, 'API Key 输入框');
ok(sawGroupCheckboxes >= 2, `分组复选框（${sawGroupCheckboxes} 个 ≥ 2：default 禁用 + 已启用 cc-cheap）`);
ok(sawSaveButton, '保存按钮');
ok(sawTextarea, '模型白名单 textarea');

console.log('== loading → ready 响应式更新（不再被 setDraft(undefined) bailout 卡死） ==');
{
  let snap = { status: 'loading', value: undefined };
  const listeners = [];
  const dynamicScope = {
    getSnapshot: () => snap,
    subscribe: (fn) => { listeners.push(fn); return () => {}; },
  };
  hookStates = []; hookIndex = 0; pendingEffects.length = 0;
  let t = section.component({ settingsScope: dynamicScope, settingsMirror: mirrorInstance, label: 'God Agent' });
  for (const fn of pendingEffects) fn();
  const findText = (node, needle) => {
    if (!node) return false;
    if (typeof node === 'string') return node.includes(needle);
    if (Array.isArray(node)) return node.some((c) => findText(c, needle));
    if (typeof node === 'object' && node.$$el) return findText(node.children, needle);
    return false;
  };
  ok(findText(t, '等待God Agent主配置就绪'), 'loading 态显示等待文案');
  snap = { status: 'ready', value: { enabled: true, enabledGroups: ['default', 'cn'], enabledModelIds: [], refreshMinutes: 30 } };
  listeners.forEach((fn) => fn());
  hookIndex = 0; pendingEffects.length = 0;
  t = section.component({ settingsScope: dynamicScope, settingsMirror: mirrorInstance, label: 'God Agent' });
  ok(!findText(t, '等待God Agent主配置就绪'), 'subscribe 更新 snapshot 后立即变为 ready，不再卡等待');
}

console.log('== mirror 退回 idle 时自动通过 ensure() 重试 + 10s slow 显示重试按钮 ==');
const realSetTimeout = globalThis.setTimeout;
const timers = [];
globalThis.setTimeout = (fn, ms) => { timers.push([fn, ms]); return timers.length; };
try {
  hookStates = []; hookIndex = 0; pendingEffects.length = 0;
  let ensureCount = 0;
  const loadingScope = { getSnapshot: () => ({ status: 'loading' }), subscribe: () => () => {} };
  const idleMirror = {
    getSnapshot: () => ({ status: 'idle', view: undefined, error: 'ws timeout' }),
    subscribe: () => () => {},
    ensure: async () => { ensureCount++; },
  };
  let slowTree = section.component({ settingsScope: loadingScope, settingsMirror: idleMirror, label: 'God Agent' });
  for (const fn of pendingEffects) fn();
  const t1500 = timers.find(([, ms]) => ms === 1500);
  const t10000 = timers.find(([, ms]) => ms === 10000);
  ok(!!t1500, '注册 1.5s 轻量重试定时器');
  ok(!!t10000, '注册 10s slow 定时器');
  t1500[0]();
  await new Promise((r) => setImmediate(r));
  ok(ensureCount === 1, 'idle 时调用 mirror.ensure() 重拉 describe');
  t10000[0]();
  hookIndex = 0; pendingEffects.length = 0;
  slowTree = section.component({ settingsScope: loadingScope, settingsMirror: idleMirror, label: 'God Agent' });
  const textOf = (n) => (typeof n === 'string' ? n : Array.isArray(n) ? n.map(textOf).join('') : n?.$$el ? textOf(n.children) : '');
  const fullText = textOf(slowTree);
  ok(fullText.includes('ws timeout') && fullText.includes('重试'), 'slow/错误态展示真实 error 与手动重试按钮');
} finally {
  globalThis.setTimeout = realSetTimeout;
}

console.log('== save 不误清空未编辑的 secret apiKey ==');
{
  const mutateCalls = [];
  const saveScope = {
    getSnapshot: () => ({ status: 'ready', value: { enabled: true, enabledGroups: ['default'], enabledModelIds: [], refreshMinutes: 30 } }),
    subscribe: () => () => {},
    mutate: async (ops) => { mutateCalls.push(ops); return true; },
  };
  hookStates = []; hookIndex = 0; pendingEffects.length = 0;
  let t = section.component({ settingsScope: saveScope, settingsMirror: mirrorInstance, label: 'God Agent' });
  // 找到刷新周期 input 并触发 onChange，形成仅含 refreshMinutes 的 draft
  const findNode = (node, pred) => {
    if (!node || typeof node !== 'object') return null;
    if (node.$$el) {
      if (pred(node)) return node;
      for (const c of node.children) { const r = findNode(c, pred); if (r) return r; }
    } else if (Array.isArray(node)) {
      for (const c of node) { const r = findNode(c, pred); if (r) return r; }
    }
    return null;
  };
  const refreshInput = findNode(t, (n) => n.type === 'input' && n.props?.id === 'dsh-godagent-refresh');
  refreshInput.props.onChange({ target: { value: '15' } });
  hookIndex = 0; pendingEffects.length = 0;
  t = section.component({ settingsScope: saveScope, settingsMirror: mirrorInstance, label: 'God Agent' });
  const saveBtn = findNode(t, (n) => n.type === 'button' && n.children.includes('保存'));
  await saveBtn.props.onClick();
  ok(mutateCalls.length === 1, '使用原子 mutate 一次写入');
  ok(!mutateCalls[0].some((op) => op.path?.[0] === 'apiKey'), '未编辑 apiKey 时不写入空字符串覆盖已有 secret');
  ok(mutateCalls[0].some((op) => op.path?.[0] === 'refreshMinutes' && op.value === 15), '正确写入修改后的 refreshMinutes=15');
}

const textOf = (n) => (typeof n === 'string' ? n : Array.isArray(n) ? n.map(textOf).join('') : n?.$$el ? textOf(n.children) : '');
const findNode = (node, pred) => {
  if (!node || typeof node !== 'object') return null;
  if (node.$$el) {
    if (pred(node)) return node;
    for (const c of node.children) { const r = findNode(c, pred); if (r) return r; }
  } else if (Array.isArray(node)) {
    for (const c of node) { const r = findNode(c, pred); if (r) return r; }
  }
  return null;
};

console.log('== 默认分组可取消勾选 ==');
{
  // 找到 code 对应的分组行里的复选框（行是 label，首个子节点是 input，第二个是 code 的 span）
  const findGroupRow = (node, code) => findNode(node, (n) => {
    if (n.type !== 'label' || !Array.isArray(n.children)) return false;
    const spans = n.children.filter((c) => c?.$$el);
    return spans.some((c) => Array.isArray(c.children) && c.children.includes(code));
  });
  const renderWith = async (value) => {
    const scope = {
      getSnapshot: () => ({ status: 'ready', value }),
      subscribe: () => () => {},
      mutate: async () => true,
    };
    hookStates = []; hookIndex = 0; pendingEffects.length = 0;
    section.component({ settingsScope: scope, settingsMirror: mirrorInstance, label: 'God Agent' });
    for (const fn of pendingEffects) fn();
    await new Promise((r) => setImmediate(r));
    hookIndex = 0; pendingEffects.length = 0;
    return { scope, tree: section.component({ settingsScope: scope, settingsMirror: mirrorInstance, label: 'God Agent' }) };
  };

  const { tree } = await renderWith({ enabled: true, defaultGroup: true, enabledGroups: ['cc-cheap'], enabledModelIds: [], refreshMinutes: 30 });
  const row = findGroupRow(tree, 'default');
  const cb = row?.children?.find((c) => c?.$$el && c.type === 'input' && c.props?.type === 'checkbox');
  ok(!!cb, '找到 default 分组复选框');
  ok(cb && cb.props.disabled !== true, 'default 复选框不再禁用（可取消勾选）');
  ok(cb && cb.props.checked === true, 'default 默认勾选');

  // 旧配置：enabledGroups 里带 'default'（无 defaultGroup 字段）→ 仍显示为勾选
  const legacy = await renderWith({ enabled: true, enabledGroups: ['default', 'cn'], enabledModelIds: [], refreshMinutes: 30 });
  const legacyCb = findGroupRow(legacy.tree, 'default')?.children?.find((c) => c?.$$el && c.type === 'input' && c.props?.type === 'checkbox');
  ok(legacyCb && legacyCb.props.checked === true, '旧配置 enabledGroups 含 default 时显示为已勾选');

  // 回归：旧配置（enabledGroups 仍含 'default'，无 defaultGroup 字段）点击取消 → 必须立刻显示为未勾选，
  // 不能被 `enabledGroups.includes('default')` 兜底覆盖回 true。
  {
    const legacyScope = {
      getSnapshot: () => ({ status: 'ready', value: { enabled: true, enabledGroups: ['default', 'cn-vip'], enabledModelIds: [], refreshMinutes: 30 } }),
      subscribe: () => () => {},
      mutate: async () => true,
    };
    hookStates = []; hookIndex = 0; pendingEffects.length = 0;
    let t = section.component({ settingsScope: legacyScope, settingsMirror: mirrorInstance, label: 'God Agent' });
    for (const fn of pendingEffects) fn();
    await new Promise((r) => setImmediate(r));
    hookIndex = 0; pendingEffects.length = 0;
    t = section.component({ settingsScope: legacyScope, settingsMirror: mirrorInstance, label: 'God Agent' });
    const cb = findGroupRow(t, 'default')?.children?.find((c) => c?.$$el && c.type === 'input' && c.props?.type === 'checkbox');
    cb.props.onChange({ target: { checked: false } });
    hookIndex = 0; pendingEffects.length = 0;
    const after = section.component({ settingsScope: legacyScope, settingsMirror: mirrorInstance, label: 'God Agent' });
    const cbAfter = findGroupRow(after, 'default')?.children?.find((c) => c?.$$el && c.type === 'input' && c.props?.type === 'checkbox');
    ok(cbAfter && cbAfter.props.checked === false, '旧配置含残留 default 时，取消勾选立即生效（不再被兜底覆盖）');
  }

  // 取消勾选后保存：defaultGroup=false 且 enabledGroups 不再强制包含 default
  const mutateCalls = [];
  const { scope: scope2, tree: tree2 } = await renderWith({ enabled: true, defaultGroup: true, enabledGroups: ['cc-cheap'], enabledModelIds: [], refreshMinutes: 30 });
  scope2.mutate = async (ops) => { mutateCalls.push(ops); return true; };
  const cb2 = findGroupRow(tree2, 'default')?.children?.find((c) => c?.$$el && c.type === 'input' && c.props?.type === 'checkbox');
  cb2.props.onChange({ target: { checked: false } });
  hookIndex = 0; pendingEffects.length = 0;
  const tree3 = section.component({ settingsScope: scope2, settingsMirror: mirrorInstance, label: 'God Agent' });
  const saveBtn = findNode(tree3, (n) => n.type === 'button' && n.children.includes('保存'));
  await saveBtn.props.onClick();
  const ops = mutateCalls[0] ?? [];
  const groupOp = ops.find((o) => o.path?.[0] === 'enabledGroups');
  const defaultOp = ops.find((o) => o.path?.[0] === 'defaultGroup');
  ok(defaultOp && defaultOp.value === false, '取消勾选后保存写入 defaultGroup=false');
  ok(groupOp && !groupOp.value.includes('default') && groupOp.value.includes('cc-cheap'), 'enabledGroups 不再强制包含 default');
}

console.log('== 状态栏展示独立登录邮箱与积分 ==');
{
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/api/god-agent/groups')) {
      return { ok: true, status: 200, json: async () => ({ code: 0, data: [{ code: 'default', name: '默认分组', multiplier: 1, model_count: 114 }] }) };
    }
    if (u.includes('/plugins/dsh-connect-godagent/status')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          authMode: 'standalone',
          account: { uid: 77, email: 'standalone@gptgod.online', credits: 123.45, checkin: true },
          totalModels: 188,
          lastError: null,
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  try {
    hookStates = []; hookIndex = 0; pendingEffects.length = 0;
    let t = section.component({ settingsScope: scopeInstance, settingsMirror: mirrorInstance, label: 'God Agent' });
    for (const fn of pendingEffects) fn();
    await new Promise((r) => setImmediate(r));
    hookIndex = 0; pendingEffects.length = 0;
    t = section.component({ settingsScope: scopeInstance, settingsMirror: mirrorInstance, label: 'God Agent' });
    const txt = textOf(t);
    ok(txt.includes('已独立登录'), '状态栏显示“已独立登录”徽章');
    ok(txt.includes('standalone@gptgod.online'), '状态栏显示当前登录邮箱');
    ok(txt.includes('123.45'), '状态栏显示积分余额');
    ok(txt.includes('188 模型'), '状态栏显示已挂载模型总数');
  } finally {
    globalThis.fetch = prevFetch;
  }
}

console.log('== 邮箱密码登录提交流程 ==');
{
  const prevFetch = globalThis.fetch;
  let loginPayload;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('/api/god-agent/groups')) {
      return { ok: true, status: 200, json: async () => ({ code: 0, data: [{ code: 'default', name: '默认分组', multiplier: 1, model_count: 100 }] }) };
    }
    if (u.includes('/plugins/dsh-connect-godagent/status')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, authMode: 'none', account: null, totalModels: 0, lastError: null }) };
    }
    if (u.includes('/plugins/dsh-connect-godagent/auth/login')) {
      loginPayload = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          authMode: 'standalone',
          account: { uid: 88, email: loginPayload.email, credits: 50 },
          totalModels: 96,
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  try {
    hookStates = []; hookIndex = 0; pendingEffects.length = 0;
    let t = section.component({ settingsScope: scopeInstance, settingsMirror: mirrorInstance, label: 'God Agent' });
    for (const fn of pendingEffects) fn();
    await new Promise((r) => setImmediate(r));
    const rerender = () => { hookIndex = 0; pendingEffects.length = 0; return section.component({ settingsScope: scopeInstance, settingsMirror: mirrorInstance, label: 'God Agent' }); };
    t = rerender();
    const pwTabBtn = findNode(t, (n) => n.type === 'button' && textOf(n) === '邮箱密码登录');
    ok(!!pwTabBtn, '存在“邮箱密码登录”Tab');
    pwTabBtn.props.onClick();
    t = rerender();

    const emailInput = findNode(t, (n) => n.type === 'input' && n.props?.id === 'dsh-godagent-login-email');
    const pwInput = findNode(t, (n) => n.type === 'input' && n.props?.id === 'dsh-godagent-login-password');
    ok(!!emailInput && !!pwInput, '渲染邮箱与密码输入框');
    emailInput.props.onChange({ target: { value: 'alice@example.com' } });
    pwInput.props.onChange({ target: { value: 'my-pass-123' } });
    t = rerender();

    const submitBtn = findNode(t, (n) => n.type === 'button' && textOf(n) === '登录');
    await submitBtn.props.onClick();
    t = rerender();
    ok(loginPayload?.email === 'alice@example.com' && loginPayload?.password === 'my-pass-123', '提交邮箱与密码到 /auth/login');
    const afterTxt = textOf(t);
    ok(afterTxt.includes('已独立登录') && afterTxt.includes('alice@example.com'), '登录成功后状态栏切换为独立登录并展示邮箱');
  } finally {
    globalThis.fetch = prevFetch;
  }
}

console.log('== 扫码授权启动渲染 <svg> 二维码与短码并轮询成功 ==');
{
  const prevFetch = globalThis.fetch;
  const realSetTimeout2 = globalThis.setTimeout;
  const realClearTimeout2 = globalThis.clearTimeout;
  const pollTimers = [];
  globalThis.setTimeout = (fn, ms) => {
    if (ms === 2000) {
      pollTimers.push(fn);
      return pollTimers.length;
    }
    return realSetTimeout2(fn, ms);
  };
  globalThis.clearTimeout = (id) => { try { realClearTimeout2(id); } catch {} };

  let pollCalled = 0;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('/api/god-agent/groups')) {
      return { ok: true, status: 200, json: async () => ({ code: 0, data: [{ code: 'default', name: '默认分组', multiplier: 1, model_count: 100 }] }) };
    }
    if (u.includes('/plugins/dsh-connect-godagent/status')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, authMode: 'none', account: null, totalModels: 0, lastError: null }) };
    }
    if (u.includes('/plugins/dsh-connect-godagent/auth/qr?action=start')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          loginId: 'qr-login-1',
          code: 'A7KD93MP',
          displayCode: 'A7KD-93MP',
          url: 'https://gptgod.online/qr?c=A7KD93MP',
          qr: { size: 33, modules: 29, margin: 2, path: 'M2 2h7v1h-7z' },
        }),
      };
    }
    if (u.includes('/plugins/dsh-connect-godagent/auth/qr?action=poll')) {
      pollCalled += 1;
      const body = JSON.parse(init.body);
      ok(body.loginId === 'qr-login-1', '轮询携带 loginId');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          status: 'approved',
          authMode: 'standalone',
          account: { uid: 99, email: 'qruser@example.com', credits: 66 },
          totalModels: 140,
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  try {
    hookStates = []; hookIndex = 0; pendingEffects.length = 0;
    let t = section.component({ settingsScope: scopeInstance, settingsMirror: mirrorInstance, label: 'God Agent' });
    for (const fn of pendingEffects) fn();
    await new Promise((r) => setImmediate(r));
    const rerender = () => { hookIndex = 0; pendingEffects.length = 0; return section.component({ settingsScope: scopeInstance, settingsMirror: mirrorInstance, label: 'God Agent' }); };
    t = rerender();

    const startQrBtn = findNode(t, (n) => n.type === 'button' && textOf(n) === '生成授权二维码 / 短码');
    ok(!!startQrBtn, '存在“生成授权二维码 / 短码”按钮');
    await startQrBtn.props.onClick();
    t = rerender();
    for (const fn of pendingEffects) fn(); // 挂载 QR 轮询 effect

    const qrSvg = findNode(t, (n) => n.type === 'svg' && n.props?.['aria-label'] === 'gptgod 授权二维码');
    const qrLink = findNode(t, (n) => n.type === 'a' && n.props?.href === 'https://gptgod.online/qr?c=A7KD93MP');
    ok(!!qrSvg, '渲染内联 <svg> 二维码');
    ok(!!qrLink && textOf(t).includes('A7KD-93MP'), '渲染 8 位短码与网页一键批准链接');
    ok(pollTimers.length >= 1, '注册 2000ms QR 轮询定时器');
    await pollTimers[0]();
    t = rerender();
    ok(pollCalled === 1 && textOf(t).includes('qruser@example.com'), '轮询 approved 后更新登录状态并收起面板');
  } finally {
    globalThis.setTimeout = realSetTimeout2;
    globalThis.clearTimeout = realClearTimeout2;
    globalThis.fetch = prevFetch;
  }
}

console.log('== 保存配置触发 /catalog/refresh ==');
{
  const prevFetch = globalThis.fetch;
  let refreshHits = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/plugins/dsh-connect-godagent/catalog/refresh')) {
      refreshHits += 1;
      return { ok: true, status: 200, json: async () => ({ ok: true, authMode: 'apikey', account: null, totalModels: 55 }) };
    }
    return { ok: true, status: 200, json: async () => ({ code: 0, data: [] }) };
  };
  try {
    const saveScope2 = {
      getSnapshot: () => ({ status: 'ready', value: { enabled: true, enabledGroups: ['default'], enabledModelIds: [], refreshMinutes: 30 } }),
      subscribe: () => () => {},
      mutate: async () => true,
    };
    hookStates = []; hookIndex = 0; pendingEffects.length = 0;
    let t = section.component({ settingsScope: saveScope2, settingsMirror: mirrorInstance, label: 'God Agent' });
    const refreshInput = findNode(t, (n) => n.type === 'input' && n.props?.id === 'dsh-godagent-refresh');
    refreshInput.props.onChange({ target: { value: '20' } });
    hookIndex = 0; pendingEffects.length = 0;
    t = section.component({ settingsScope: saveScope2, settingsMirror: mirrorInstance, label: 'God Agent' });
    const saveBtn = findNode(t, (n) => n.type === 'button' && n.children.includes('保存'));
    await saveBtn.props.onClick();
    hookIndex = 0; pendingEffects.length = 0;
    t = section.component({ settingsScope: saveScope2, settingsMirror: mirrorInstance, label: 'God Agent' });
    ok(refreshHits === 1 && textOf(t).includes('55'), '保存配置后立即调用 /catalog/refresh 并更新已挂载模型数');
  } finally {
    globalThis.fetch = prevFetch;
  }
}

console.log('== 按分组勾选模型：展开、取消一个、清空后保存 ==');
{
  const prevFetch = globalThis.fetch;
  // 状态接口直接给出 cc-cheap 的可选模型清单（具名分组的 models 列表）。
  globalThis.fetch = async (url) => {
    if (String(url).includes('/plugins/dsh-connect-godagent/status')) {
      // 状态接口的响应体本身就是插件状态对象（groups 与 authMode 同级）。
      return { ok: true, status: 200, json: async () => ({ ok: true, authMode: 'apikey', account: null, groups: [
        { code: 'cc-cheap', name: 'ClaudeCode 青春版', multiplier: 0.4, models: ['claude-a', 'claude-b', 'claude-c'], modelListAvailable: true },
      ] }) };
    }
    return { ok: true, status: 200, json: async () => ({ code: 0, data: [] }) };
  };
  try {
    const mutateCalls = [];
    const modelScope = {
      getSnapshot: () => ({ status: 'ready', value: { enabled: true, defaultGroup: false, enabledGroups: ['cc-cheap'], enabledModelIds: [], enabledModelsByGroup: {}, refreshMinutes: 30 } }),
      subscribe: () => () => {},
      mutate: async (ops) => { mutateCalls.push(ops); return true; },
    };
    const rerender = () => { hookIndex = 0; pendingEffects.length = 0; return section.component({ settingsScope: modelScope, settingsMirror: mirrorInstance, label: 'God Agent' }); };
    hookStates = []; hookIndex = 0; pendingEffects.length = 0;
    rerender();
    for (const fn of pendingEffects) fn();
    await new Promise((r) => setImmediate(r));
    let t = rerender();
    const pickBtn = findNode(t, (n) => n.type === 'button' && n.children.includes('选择模型'));
    ok(!!pickBtn, '分组行提供“选择模型”按钮');
    pickBtn.props.onClick();
    t = rerender();
    // 模型行 = label[checkbox, span(title=模型 id)]
    const modelBoxes = (tree) => {
      const boxes = [];
      (function walk(node) {
        if (!node || typeof node !== 'object') return;
        if (node.$$el) {
          const [input, label] = node.children;
          if (node.type === 'label' && input?.$$el && input.type === 'input' && input.props?.type === 'checkbox' && label?.props?.title) boxes.push(input);
          node.children.forEach(walk);
        } else if (Array.isArray(node)) node.forEach(walk);
      })(tree);
      return boxes;
    };
    ok(modelBoxes(t).length === 3 && modelBoxes(t).every((b) => b.props.checked === true), '展开后列出 3 个模型，未配置时全部视为已选');
    ok(textOf(t).includes('3 / 3 已选'), '未配置时显示 3 / 3 已选');
    modelBoxes(t)[0].props.onChange();
    t = rerender();
    ok(textOf(t).includes('2 / 3 已选') && modelBoxes(t).filter((b) => b.props.checked).length === 2, '取消一个模型后显示 2 / 3 已选');
    modelBoxes(t)[1].props.onChange();
    t = rerender();
    ok(textOf(t).includes('1 / 3 已选') && modelBoxes(t).map((b) => b.props.checked).join() === 'false,false,true', '再取消下一个模型后只剩最后一个保持勾选，之前取消的不会被重新选中');
    modelBoxes(t)[0].props.onChange();
    t = rerender();
    ok(textOf(t).includes('2 / 3 已选') && modelBoxes(t).map((b) => b.props.checked).join() === 'true,false,true', '重新勾选第一个模型后为 2 / 3 已选');
    modelBoxes(t)[0].props.onChange();
    t = rerender();
    ok(textOf(t).includes('1 / 3 已选') && modelBoxes(t).map((b) => b.props.checked).join() === 'false,false,true', '再次取消第一个模型后回到 1 / 3 已选');
    const clearBtn = findNode(t, (n) => n.type === 'button' && n.children.includes('清空'));
    clearBtn.props.onClick();
    t = rerender();
    ok(textOf(t).includes('0 / 3 已选') && modelBoxes(t).every((b) => b.props.checked === false), '“清空”后显示 0 / 3 已选');
    const saveBtn = findNode(t, (n) => n.type === 'button' && n.children.includes('保存'));
    await saveBtn.props.onClick();
    const groupOp = mutateCalls.flatMap((ops) => ops).find((op) => op.path?.[0] === 'enabledModelsByGroup');
    ok(JSON.stringify(groupOp?.value) === JSON.stringify({ 'cc-cheap': [] }), '保存时原样写入空数组（该分组不接入任何模型），不再被丢弃');
  } finally {
    globalThis.fetch = prevFetch;
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
