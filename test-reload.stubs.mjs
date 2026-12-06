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
