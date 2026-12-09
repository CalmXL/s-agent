---
trigger: model_decision
description: 在项目中使用 Vercel AI SDK v7（ai@^7）调用 streamText、读取 usage / inputTokenDetails / providerMetadata / finalStep 时激活，用于检查并避免已知的 v7 破坏性变更与弃用 API。
---

# AI SDK v7 使用注意事项与常见问题

在当前仓库后续章节或新模块中使用 `ai` v7（如 `streamText`、`usage` 统计与成本追踪）时，务必核对以下变更：

1. **`result.providerMetadata` / `result.response` / `result.request` 已弃用**
   - `StreamTextResult` 上的 `providerMetadata`、`response`、`request` 均已标记 `@deprecated`。
   - **正确做法**：先 `const finalStep = await result.finalStep;`，再读取 `finalStep.providerMetadata`、`finalStep.response`、`finalStep.request`。
   - `result.totalUsage` 同样已弃用，改用 `result.usage`。

2. **Prompt Cache 统计字段已迁移到 `usage.inputTokenDetails`**
   - `ai` v7 不再通过顶层 `usage.cachedInputTokens` 或 `providerMetadata.openai.cachedTokens` 返回缓存命中数（部分 OpenAI 兼容实现中 `providerMetadata.openai` 为 `{}`）。
   - 标准结构为：
     - `usage.inputTokenDetails?.noCacheTokens`：未命中缓存的输入 token 数
     - `usage.inputTokenDetails?.cacheReadTokens`：缓存命中读取的 token 数
     - `usage.inputTokenDetails?.cacheWriteTokens`：缓存写入的 token 数（可能为 `undefined`）
   - **正确做法**：优先使用 `usage.inputTokenDetails`（`noCacheTokens`、`cacheReadTokens`、`cacheWriteTokens`），并仅在缺失时再兜底 `usage.cachedInputTokens`、`usage.raw?.prompt_tokens_details?.cached_tokens` 与 `providerMetadata`。
