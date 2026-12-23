import { createDeepSeek } from "@ai-sdk/deepseek";
import { createOpenAI } from "@ai-sdk/openai";
import { createMockModel } from "./mock-model.js";

export function createModel() {
  const provider = (process.env.LLM_PROVIDER ?? "deepseek").toLowerCase();
  const modelId = process.env.LLM_MODEL;

  if (provider === "deepseek") {
    const apiKey = process.env.DEEPSEEK_API_KEY ?? process.env.DASHSCOPE_API_KEY;
    if (!apiKey) return createMockModel();
    const deepseek = createDeepSeek({ apiKey });
    return deepseek(modelId ?? "deepseek-flash");
  }

  if (provider === "qwen") {
    const apiKey = process.env.DASHSCOPE_API_KEY;
    if (!apiKey) return createMockModel();
    const qwen = createOpenAI({
      baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      apiKey,
    });
    return qwen.chat(modelId ?? "qwen-plus");
  }

  return createMockModel();
}
