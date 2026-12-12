// test-reload.mjs 用的宿主包桩。
// 这些包由 DSH 宿主在运行时提供，npm 上的版本很旧，CI 装不到宿主实际使用的那一版；
// test-reload.mjs 在解析不到它们时（例如 CI）回退到本文件，本机装有宿主包时仍用真实实现。
// 只需覆盖 lib/index.js 导入的符号；本测试验证的是插件自己的注册/注销逻辑，不依赖桩的内部行为。

export class PiAiAdapter {
  // 让测试能识别当前用的是桩，从而跳过只对真实适配器有意义的断言。
  static isTestStub = true;

  constructor(options) {
    this.options = options;
  }

  profiles() {
    return this.options.profiles();
  }
}

export function resolveRetryPolicy() {
  return { label: 'stub retry policy' };
}

export function resolveImageAttachmentAccess() {
  return undefined;
}

export function createProvider(options) {
  return { ...options, models: options.models ?? [] };
}

export function openAICompletionsApi() {
  return { id: 'openai-completions' };
}

// 最小 schema 桩。方法名必须与宿主真实 schemastery（3.20.0）一致：真实包的字典类型是
// z.dict(inner)，没有 z.record。桩里曾经“顺手”定义了 z.record，结果测试全绿、宿主导入却报
// `z.record is not a function`，所以这里对桩不认识的静态方法直接抛错，不再静默兜底。
const schema = {
  default(value) { return { ...this, defaultValue: value }; },
  description() { return this; },
  role() { return this; },
  volatile() { return this; },
  step() { return this; },
  min() { return this; },
};
const makeSchema = () => ({ ...schema });
const z = Object.assign(() => makeSchema(), { object: () => Object.assign((value) => value, makeSchema()) });
// 与真实包 defineMethod 登记的全部类型名一致（见 schemastery/lib/index.mjs 末尾）。
for (const name of [
  'is', 'any', 'never', 'const', 'string', 'number', 'boolean', 'bitset', 'function',
  'array', 'dict', 'tuple', 'union', 'intersect', 'transform',
]) z[name] = makeSchema;
export default new Proxy(z, {
  get(target, prop) {
    if (typeof prop === 'string' && !(prop in target) && !['then', 'catch', 'finally'].includes(prop)) {
      throw new TypeError(`test stub: Schema.${prop} 不存在于宿主 schemastery，请核对真实 API 后再改桩`);
    }
    return Reflect.get(target, prop);
  },
});
