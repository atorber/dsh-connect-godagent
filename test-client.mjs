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
ok(registered.includes('dsh-connect-godagent'), 'ModuleLoader.load 以包名注册');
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

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
