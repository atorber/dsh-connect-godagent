// 端到端冒烟测试：node test-e2e.mjs [providerId] [modelId] [effort]
// 例: node test-e2e.mjs godagent claude-haiku-4-5-20251001
//     node test-e2e.mjs godagent:cc-cheap claude-opus-5 low
import { Config, apply } from './lib/index.js';

const PROVIDER = process.argv[2] ?? 'godagent';
const MODEL = process.argv[3] ?? 'claude-haiku-4-5-20251001';
const EFFORT = process.argv[4] ?? undefined;

// 用 real config 启用两个代表性分组：default(1×) + cc-cheap(0.4×)
const config = Config({ enabled: true, enabledGroups: ['default', 'cc-cheap', 'codex'] });
const releases = [];
// 模拟真实 cordis：只有 ctx.effect 的清理函数会在 fiber 卸载时执行；
// 故意不提供 ctx.on('dispose')——cordis 根本没有 'dispose' 事件（这正是重载报
// "an adapter for provider godagent is already registered" 的根因）。
const live = new Map(); // provider → 'registered'，用于断言卸载后不残留
const unregisterFns = [];
const ctx = {
  fiber: { entry: { options: { id: 'dsh-connect-godagent' } } },
  logger: {
    info: (m) => console.log('[info]', m),
    warn: (m) => console.log('[warn]', m),
    debug: (m) => console.log('[debug]', m),
  },
  effect: (setup, label) => {
    const dispose = setup();
    releases.push({ label, dispose });
    return dispose;
  },
  // cordis 没有 'dispose' 事件：这里如实模拟"注册了也永不触发"，防止再用 ctx.on('dispose') 掩盖问题。
  on: (event, listener) => {
    if (event === 'dispose') return () => {};
    throw new Error(`unexpected ctx.on(${String(event)})`);
  },
  llm: {
    registerAdapter: (providers, adapter) => {
      for (const p of providers) {
        if (live.has(p)) throw new Error(`an adapter for provider "${p}" is already registered`);
        // 真实 PiAiAdapter 用 profiles 表当身份表：注册没有 profile 的 provider，
        // 模型选择器会报 `pi-ai adapter does not own provider "<id>"`。
        // 真实 PiAiAdapter 没有公开 profiles()，冒烟环境能拿到时才做身份校验。
        const owned = typeof adapter.profiles === 'function' ? adapter.profiles() : null;
        if (owned && !owned.has(p)) throw new Error(`pi-ai adapter does not own provider "${p}"`);
        live.set(p, 'registered');
      }
      console.log('[registerAdapter]', providers.join(', '));
      globalThis.__adapter = adapter;
      const off = () => { for (const p of providers) live.delete(p); };
      unregisterFns.push(off);
      return off;
    },
    registerConfigurableProviders: (list) => {
      for (const p of list) console.log('[provider]', p.provider, '→', p.displayName);
      return () => {};
    },
    registerModelDiscovery: (_ns, fn) => {
      globalThis.__discovery = fn;
      return () => {};
    },
  },
};
// 真实宿主只有在 webServer 服务可用时才调用 inject 回调；本冒烟环境没有该服务，故不回调。
ctx.inject = () => {};

await apply(ctx, config);

// discovery 按 provider 查询
for (const p of ['godagent', 'godagent:cc-cheap', 'godagent:codex']) {
  const list = await globalThis.__discovery({ provider: p });
  console.log(`[discovery] ${p}: ${list.length} models`);
  for (const m of list.slice(0, 3)) console.log(`    · ${m.name}`);
}

// 真实流式对话（走指定分组）
console.log(`\n[stream] provider=${PROVIDER} model=${MODEL} effort=${EFFORT ?? '<none>'}`);
const chunks = [];
for await (const chunk of globalThis.__adapter.stream({
  provider: PROVIDER,
  model: MODEL,
  ...(EFFORT ? { reasoningEffort: EFFORT } : {}),
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply with exactly: PONG' }] }],
})) {
  chunks.push(chunk);
  if (chunk.type === 'text-delta') process.stdout.write(chunk.text ?? '');
  else if (chunk.type !== 'text-delta') console.log(`[chunk] ${chunk.type}`, JSON.stringify(chunk).slice(0, 140));
}
console.log('\n[OK] chunks:', chunks.length);

// 重载安全：模拟 fiber 卸载 → 重新 apply，不得出现 "already registered"。
console.log('\n[reload] 模拟插件卸载后重新 apply…');
for (const { label, dispose } of releases.splice(0).reverse()) {
  try { await dispose?.(); } catch (err) { console.log('[dispose error]', label, err?.message); }
}
if (live.size) throw new Error(`卸载后仍有残留注册: ${[...live.keys()].join(', ')}`);
console.log('[reload] 卸载后无残留注册 ✓');
await apply(ctx, config);
console.log(`[reload] 重新 apply 成功，当前注册 provider: ${[...live.keys()].join(', ')} ✓`);
for (const { dispose } of releases.splice(0).reverse()) { try { await dispose?.(); } catch {} }
process.exit(0);
