# AI SDK v7 常见问题记录

记录在本项目中升级或使用 `ai` v7（`ai@^7.0.184`）时遇到的接口变化与踩坑点，后续在各章节或新模块中复用相关代码时可对照查证。

---

## 1. `StreamTextResult.providerMetadata` 等字段已弃用

- **现象**：TypeScript 提示 `result.providerMetadata` 已弃用（`@deprecated Use finalStep.providerMetadata instead.`）。
- **原因**：在多步工具调用场景下，请求/响应/厂商元数据属于单步维度，AI SDK v7 将它们统一收口到 `finalStep` 上。
- **修改方式**：
  ```ts
  const finalStep = await result.finalStep;
  const stepResponse = finalStep.response;
  const stepProviderMetadata = finalStep.providerMetadata;
  const stepUsage = await result.usage; // 注意：totalUsage 也已弃用，统一用 usage
  ```
- **相关文件**：[agent-loop.ts](file:///d:/code/s-agent/10-sa-cache-and-cost/src/agent/agent-loop.ts)

---

## 2. `usage` 中的 Prompt Cache 字段迁移到 `inputTokenDetails`

- **现象**：`usage.cachedInputTokens` 为 `undefined`，`providerMetadata.openai` 为空对象 `{}`，导致缓存命中统计始终为 `0`。
- **实际返回结构**（`ai` v7）：
  ```json
  {
    "inputTokens": 1273,
    "inputTokenDetails": {
      "noCacheTokens": 249,
      "cacheReadTokens": 1024,
      "cacheWriteTokens": undefined
    },
    "outputTokens": 457,
    "outputTokenDetails": { "textTokens": 429, "reasoningTokens": 28 },
    "totalTokens": 1730,
    "raw": {
      "prompt_tokens": 1273,
      "completion_tokens": 457,
      "total_tokens": 1730,
      "prompt_tokens_details": { "cached_tokens": 1024 },
      "completion_tokens_details": { "reasoning_tokens": 28 }
    },
    "providerMetadata": { "openai": {} }
  }
  ```
- **修改方式**：
  - 缓存读取优先读 `usage.inputTokenDetails?.cacheReadTokens`。
  - 缓存写入优先读 `usage.inputTokenDetails?.cacheWriteTokens`。
  - 未命中缓存的输入 token 优先直接读 `usage.inputTokenDetails?.noCacheTokens`（无需再手动做 `inputTokens - cacheReadTokens`）。
  - 保留对旧版 `usage.cachedInputTokens`、`usage.raw?.prompt_tokens_details?.cached_tokens` 及 `providerMetadata` 的兜底兼容。
- **相关文件**：[tracker.ts](file:///d:/code/s-agent/10-sa-cache-and-cost/src/usage/tracker.ts)
