import { createDeepSeek } from "@ai-sdk/deepseek";
import { createOpenAI } from "@ai-sdk/openai";
import type { ModelConfig } from "./config/schema.js";
import { createMockModel } from "./mock-model.js";

const UNRESOLVED_ENV_RE = /^\$\{[A-Z_][A-Z0-9_]*\}$/;

function resolveApiKey(configured?: string, ...envFallbacks: Array<string | undefined>): string {
  if (configured && !UNRESOLVED_ENV_RE.test(configured.trim())) {
    return configured.trim();
  }
  for (const candidate of envFallbacks) {
    if (candidate && candidate.trim()) {
      return candidate.trim();
    }
  }
  return "";
}

export function createModel(config?: ModelConfig) {
  if (config) {
    const { provider, name, baseURL } = config;

    if (provider === "deepseek") {
      const apiKey = resolveApiKey(
        config.apiKey,
        process.env.DEEPSEEK_API_KEY,
        process.env.DASHSCOPE_API_KEY,
      );
      if (!apiKey) {
        console.log("  ⚠ 未配置 DeepSeek API Key，降级为 Mock 模型");
        return createMockModel();
      }
      const deepseek = createDeepSeek({
        apiKey,
        ...(baseURL ? { baseURL } : {}),
      });
      return deepseek(name || "deepseek-chat");
    }

    if (provider === "dashscope") {
      const apiKey = resolveApiKey(config.apiKey, process.env.DASHSCOPE_API_KEY);
      if (!apiKey) {
        console.log("  ⚠ 未配置 DashScope API Key，降级为 Mock 模型");
        return createMockModel();
      }
      const dashscope = createOpenAI({
        baseURL: baseURL || "https://dashscope.aliyuncs.com/compatible-mode/v1",
        apiKey,
      });
      return dashscope.chat(name || "qwen-plus-latest");
    }

    if (provider === "openai" || provider === "custom") {
      const apiKey = resolveApiKey(
        config.apiKey,
        process.env.OPENAI_API_KEY,
        process.env.CUSTOM_API_KEY,
      );
      if (!apiKey) {
        console.log(`  ⚠ 未配置 ${provider} API Key，降级为 Mock 模型`);
        return createMockModel();
      }
      const client = createOpenAI({
        ...(baseURL ? { baseURL } : {}),
        apiKey,
      });
      return client.chat(name || "gpt-4o-mini");
    }
  }

  // 兼容未传 config 时基于环境变量的回退逻辑
  const provider = (process.env.LLM_PROVIDER ?? "deepseek").toLowerCase();
  const modelId = process.env.LLM_MODEL;

  if (provider === "deepseek") {
    const apiKey = process.env.DEEPSEEK_API_KEY ?? process.env.DASHSCOPE_API_KEY;
    if (!apiKey) return createMockModel();
    const deepseek = createDeepSeek({ apiKey });
    return deepseek(modelId ?? "deepseek-chat");
  }

  if (provider === "qwen" || provider === "dashscope") {
    const apiKey = process.env.DASHSCOPE_API_KEY;
    if (!apiKey) return createMockModel();
    const qwen = createOpenAI({
      baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      apiKey,
    });
    return qwen.chat(modelId ?? "qwen-plus-latest");
  }

  return createMockModel();
}
