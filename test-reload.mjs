// 重载安全测试（完全离线）：stub globalThis.fetch，强制走真实的注册路径。
import { Config, apply } from './lib/index.js';

const json = (data) => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes('/god-agent/groups')) return json({ code: 0, data: [
    { code: 'default', name: '默认分组', multiplier: 1, models: ['*'], is_default: true },
    { code: 'cc-cheap', name: '青春版', multiplier: 0.4, models: ['claude-opus-4-6'] },
  ] });
  if (u.includes('/device/token')) return json({ code: 0, data: { token: 'gat-test', expires_in: 43200 } });
  if (u.includes('/v1/models')) return json({ object: 'list', data: [{ id: 'claude-haiku-4-5-20251001' }] });
  return json({ code: 0, data: {} });
};

const live = new Set();
const releases = [];
const makeCtx = () => ({
  fiber: { entry: { options: { id: 'dsh-connect-godagent' } } },
  logger: { info(){}, warn(){}, debug(){}, error(){} },
  effect: (setup, label) => { const d = setup(); releases.push({ label, d }); return d; },
  on: (event) => { if (event === 'dispose') return () => {}; throw new Error(`unexpected ctx.on(${event})`); },
  inject: () => {},
  llm: {
    registerAdapter: (providers) => {
      for (const p of providers) {
        if (live.has(p)) { const e = new Error(`an adapter for provider "${p}" is already registered`); e.code='DUPLICATE_ADAPTER'; throw e; }
        live.add(p);
      }
      return () => { for (const p of providers) live.delete(p); };
    },
    registerConfigurableProviders: () => () => {},
    registerModelDiscovery: () => () => {},
  },
});

const config = Config({ enabled: true, defaultGroup: true, enabledGroups: ['cc-cheap'] });
await apply(makeCtx(), config);
console.log('phase1 registered =', [...live]);
if (!live.has('godagent')) throw new Error('前置条件失败：测试未走到注册路径');
for (const { d } of releases.splice(0).reverse()) { try { await d?.(); } catch (e) { console.log('dispose err', e.message); } }
console.log('after unload  =', [...live], live.size === 0 ? '✓ 无残留' : '✗ 有残留');
await apply(makeCtx(), config);   // 同一模块实例再次 apply，模拟 DSH 重载
console.log('phase2 re-apply OK, registered =', [...live]);
for (const { d } of releases.splice(0).reverse()) { try { await d?.(); } catch {} }
console.log('final =', [...live]);
