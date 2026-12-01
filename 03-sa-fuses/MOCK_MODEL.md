# mock-model 实现说明

`src/mock-model.ts` 的实现依据是 **AI SDK 的 `LanguageModelV4` 接口规范**。它用一个本地、规则驱动的“假模型”替换真实模型 API，但保持与真实模型相同的调用协议，用于验证 Agent 主循环、工具调用和保险丝机制。

项目使用 `ai@7`，对应 V4 模型接口。当前没有接入真实模型，`src/index.ts` 中直接使用 `createMockModel()`。

## 1. 实现依据

### 1.1 满足 AI SDK 的模型接口

接口定义在 `@ai-sdk/provider` 的 `LanguageModelV4` 类型中，要求模型提供：

| 字段 | 本项目实现 | 作用 |
|---|---|---|
| `specificationVersion: 'v4'` | `src/mock-model.ts:131` | 声明遵循 V4 接口 |
| `provider` | `'mock'` | 标识提供方 |
| `modelId` | `'mock-model'` | 标识模型 |
| `supportedUrls` | 返回 `{}` | 不支持直接处理远程 URL 内容 |
| `doGenerate()` | 非流式生成 | 一次返回完整结果 |
| `doStream()` | 流式生成 | 持续返回文本、工具调用等事件 |

因此它不是随意定义的对象，而是按照 SDK 约定实现的模型适配器。

相关定义可参考：

- `node_modules/.pnpm/@ai-sdk+provider@4.0.39/node_modules/@ai-sdk/provider/dist/index.d.ts`
  - `LanguageModelV4`：约第 3640 行
  - `LanguageModelV4StreamPart`：约第 3534 行
  - `LanguageModelV4StreamResult`：约第 3609 行

### 1.2 与 `streamText()` 对接

当前主流程使用：

```ts
streamText({ model, instructions, tools, messages })
```

见 `src/agent-loop.ts:19-28`。

SDK 会把上层参数转换成 V4 格式，再调用 mock 的 `doStream()`。mock 返回的流事件也会被 SDK 解析成 `result.fullStream` 中的 `text-delta`、`tool-call`、`tool-result` 等。

整体链路：

```text
用户输入
  → agentLoop
  → streamText()
  → mockModel.doStream()
  → 返回文本流 / 工具调用流
  → AI SDK 执行 tools 中的工具
  → 工具结果写回 messages
  → 下一步再次调用 mockModel.doStream()
```

## 2. 各部分功能对应关系

### 2.1 `TEXT_RESPONSES`：预设聊天话术

位置：`src/mock-model.ts:7-12`

保存默认回复、问候回复、名字/记忆相关回复。

这里没有真正的模型推理，只是根据用户输入选择固定文本。所谓“记住名字”，实际是读取对话历史后的规则回复。

### 2.2 `extractUserText()`：提取用户文本

位置：`src/mock-model.ts:19-27`

- 从 SDK 传入的消息中筛选 `role === 'user'`。
- 只取最后一条用户消息。
- 拼接文本内容并转成小写。

它是意图识别的入口，用于识别“天气”“你好”“测试重试”等关键词。

### 2.3 `hasToolResults()`：判断是否已有工具结果

位置：`src/mock-model.ts:29-31`

检查消息中是否存在 `role === 'tool'`。

它决定下一步应该：

- **调用工具**；还是
- **根据工具结果生成最终文本**。

这模拟了真实模型“观察工具结果后再回答”的过程。

### 2.4 `detectToolIntent()`：规则版工具选择器

位置：`src/mock-model.ts:33-64`

这是 mock 的“决策核心”，替代真实模型的 Function Calling 判断。

| 规则 | 输出 |
|---|---|
| 输入“测试死循环” | 始终调用 `get_weather({city: '北京'})` |
| 输入包含天气关键词和城市名 | 调用 `get_weather` |
| 输入类似 `3 + 5` | 调用 `calculator` |
| 输入“计算”或“等于”并包含两个数字 | 调用 `calculator` |
| 已有工具结果 | 不再调用工具，返回 `null` |
| 其他输入 | 返回普通文本 |

工具名称与 `src/tools/utility-tools.ts:3-43` 中注册的 `get_weather`、`calculator` 对应。

注意：这里检查的是工具名和参数规则，并没有读取 SDK 传入的可用工具列表，也没有真正理解自然语言。

### 2.5 `pickTextResponse()`：生成普通回复

位置：`src/mock-model.ts:66-85`

分两种情况：

1. **存在工具结果**：读取最后一个工具结果，拼装成回答。
   - 天气结果 → `根据查询结果：...`
   - 计算结果 → `计算结果：...`
   - 其他结果 → `工具返回了以下信息：...`
2. **没有工具结果**：根据问候、名字等关键词返回预设文本。

这里也解释了为什么天气和计算能够形成完整闭环。

### 2.6 `isInBudgetTestMode()`：识别预算测试

位置：`src/mock-model.ts:87-96`

只要用户消息中出现“测试预算”或 `test budget`，就启用高 token 消耗数据。

它本身不是预算控制，只是让 mock 上报更大的 token 用量，便于将来观察预算统计和熔断。

### 2.7 `makeUsage()`：构造 token 消耗

位置：`src/mock-model.ts:98-109`

| 模式 | 输入 token | 输出 token | 合计 |
|---|---:|---:|---:|
| 普通模式 | 300 | 200 | 500 |
| 测试预算模式 | 3000 | 1500 | 4500 |

这个 `usage` 会随生成结果返回给 AI SDK，格式遵循 V4 的用量规范。

### 2.8 `createDelayedStream()`：模拟流式输出

位置：`src/mock-model.ts:111-126`

通过 `ReadableStream` 和 `setTimeout`，每隔一段时间发送一个事件。

作用是让 mock 不只是“瞬间返回”，而是产生类似真实模型的流式效果：

- 文本逐字输出；
- 工具调用分阶段输出；
- 可以验证主循环是否正确消费流事件。

### 2.9 `doGenerate()`：非流式生成入口

位置：`src/mock-model.ts:138-178`

完整流程：

1. “测试重试”前两次抛出 `429`，第三次成功。
2. 根据规则检测工具意图。
3. 有工具意图则返回 `tool-call`。
4. 否则返回 `text` 和 `stop`。

当前 `src/agent-loop.ts:19-28` 使用的是 `streamText()`，所以实际运行主要走 `doStream()`，不是这里。

### 2.10 `doStream()`：流式生成入口

位置：`src/mock-model.ts:180-223`

与 `doGenerate()` 逻辑对应，但返回的是一组事件。

**普通文本：**

```text
text-start
text-delta × N
text-end
finish
```

**工具调用：**

```text
tool-input-start
tool-input-delta
tool-input-end
tool-call
finish(finishReason = tool-calls)
```

这些事件类型与 `LanguageModelV4StreamPart` 的定义一致。

## 3. 三个测试入口实际对应什么

| 输入 | mock 行为 | 想验证的能力 |
|---|---|---|
| `测试死循环` | 持续请求北京天气，即使已有工具结果也继续请求 | 循环检测、重复调用熔断 |
| `测试重试` | 前两次抛出 429，第三次成功 | API 重试机制 |
| `测试预算` | 每次上报 4500 tokens | token 预算统计与预算熔断 |

### 3.1 重试测试目前不会自动重试成功

`src/agent-loop.ts:24` 明确设置了：

```ts
maxRetries: 0
```

所以 429 会直接暴露出来。mock 内部的计数会保留，需要再次发送“测试重试”，累计第三次才会成功。

### 3.2 预算测试目前只产生用量，没有真正执行预算限制

`src/index.ts:28` 定义了：

```ts
const budget: BudgetState = {used: 0, limit: 15000}
```

但 `src/agent-loop.ts:11-90` 没有累计 `budget.used`，也没有根据 `budget.limit` 停止。因此“测试预算”目前只能产生 token 用量，不会触发预算熔断。

## 4. 设计上的局限

- **不是 AI 模型**：没有推理、embedding 或真实语言理解，全部依赖关键词规则。
- **工具列表写死**：新增工具不会自动获得 mock 支持。
- **全局计数共享**：`retryTestCount` 在 `doGenerate()` 和 `doStream()` 之间共享，也会跨用户请求保留。
- **工具结果判断较粗**：只要历史中存在任意工具结果，就不再尝试识别新的工具意图。
- **只读最后一条用户消息**：无法利用完整上下文进行复杂决策。

总结：该文件是 AI SDK V4 模型接口的一个教学型本地实现，通过规则模拟文本生成、工具调用、流式输出、429 错误和 token 消耗，用来验证 Agent 主循环与保险丝机制。
