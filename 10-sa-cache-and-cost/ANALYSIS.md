# 10-sa-cache-and-cost 深度分析与全流程图

> 版本：Super Agent v0.10 — Cache & Cost
> 技术栈：TypeScript + Vercel AI SDK v7（`ai@^7.0.184`）+ `@ai-sdk/openai`（对接 DeepSeek，OpenAI 兼容接口）+ MCP SDK
> 入口：[index.ts](file:///f:/i/s-agent/10-sa-cache-and-cost/src/index.ts)，启动：`pnpm start` / `pnpm continue`

---

## 一、总体概述

这一章在前几章已有能力（工具系统、MCP、延迟工具加载、循环检测、重试、会话持久化、三层防线 + 四级上下文压缩）的基础上，新增了**「Prompt Cache 与成本可观测性」**：

| 新增能力 | 位置 | 作用 |
|---|---|---|
| 多厂商价格表 + 成本计算 | [tracker.ts](file:///f:/i/s-agent/10-sa-cache-and-cost/src/usage/tracker.ts#L25-L50) | 按 input / output / cacheRead / cacheWrite 四类 token 分别计价 |
| Usage 规范化 | [tracker.ts](file:///f:/i/s-agent/10-sa-cache-and-cost/src/usage/tracker.ts#L134-L167) | 兼容 AI SDK v7 `inputTokenDetails` 与旧版本或各厂商字段 |
| 用量持久化 | `.usage/today.jsonl` | 每步一条 JSONL 记录，方便离线分析 |
| Mock 模型的 Cache 模拟 | [mock-model.ts](file:///f:/i/s-agent/10-sa-cache-and-cost/src/mock-model.ts#L63-L102) | 用 system 前缀哈希模拟 cache 写入与命中 |
| `/context` 终端可视化 | [view.ts](file:///f:/i/s-agent/10-sa-cache-and-cost/src/context/view.ts#L58-L190) | 16×16 方块矩阵，按类别展示上下文占用（参考 Claude Code） |
| `/usage` 成本面板 | [view.ts](file:///f:/i/s-agent/10-sa-cache-and-cost/src/context/view.ts#L194-L229) | 累计 token、命中率条、实际成本 vs 无缓存成本、节省金额 |
| `/cache on/off` 开关 | [index.ts](file:///f:/i/s-agent/10-sa-cache-and-cost/src/index.ts#L443-L454) | 对比开关 cache 时的成本差 |

### 模块分层

| 层 | 文件 | 职责 |
|---|---|---|
| 入口 / REPL | `index.ts` | 初始化、快捷命令分发、回合调度 |
| Agent 内核 | `agent/agent-loop.ts`、`loop-detection.ts`、`retry.ts` | 多步推理循环、死循环检测、指数退避重试 |
| 上下文治理 | `context/defense.ts`、`compressor.ts`、`context-pipeline.ts`、`prompt-builder.ts`、`view.ts` | 三层防线、四级漏斗、System Prompt 组装、可视化 |
| 工具 | `tools/*` | 注册、读写锁、结果截断、延迟加载、MCP 接入 |
| 成本 | `usage/tracker.ts` | 价格表、usage 规范化、成本累计 |
| 会话 | `session/store.ts` | JSONL 追加式持久化 |
| 模型 | `mock-model.ts` | 无 API Key 时的本地模拟模型（含 cache 模拟） |

---

## 二、分功能流程图

### 图 1：启动初始化流程

```mermaid
flowchart TD
    A["pnpm start / continue"] --> B["加载 .env"]
    B --> C{"有 DASHSCOPE_API_KEY?"}
    C -- 是 --> C1["DeepSeek 模型 deepseek-flash"]
    C -- 否 --> C2["createMockModel 本地模拟"]
    C1 --> D["ToolRegistry 注册 10 个内置工具 + tool_search"]
    C2 --> D
    D --> E["setupMCP"]
    E --> E1{"有 GitHub Token 且可启动子进程?"}
    E1 -- 是 --> E2["MCPClient 或 SDKMCPClient 连接 GitHub MCP"]
    E1 -- 否 --> E3["MockMCPClient 降级"]
    E2 -- 失败 --> E3
    E2 --> F["MCP 工具以 mcp__server__name 注册, shouldDefer=true"]
    E3 --> F
    F --> G{"带 --continue 且会话文件存在?"}
    G -- 是 --> G1["SessionStore.load 恢复消息, 时间戳统一设为 now"]
    G -- 否 --> G2["注入 12 分钟跨度的模拟历史"]
    G2 --> G3["以 triggerTokens=300 跑一次四级管线演示"]
    G3 --> G4["清空演示历史, 从干净会话开始"]
    G1 --> H["PromptBuilder 组装 SYSTEM: coreRules + toolGuide + deferredTools + sessionContext"]
    G4 --> H
    H --> I["打印快捷命令 + 启动时渲染一次 /context"]
    I --> J["进入 REPL ask 循环"]
```

**功能描述：**
- **模型选择**：有 Key 走真实 DeepSeek（OpenAI 兼容接口），没有就用 Mock 模型，保证课程可离线演示。
- **工具注册**：内置 `read_file / write_file / list_directory / edit_file / glob / grep / bash / start_preview / web_search / web_fetch`，外加元工具 `tool_search`。
- **MCP 接入**：支持手写 JSON-RPC 客户端与官方 SDK 客户端两种实现（由 `MCP_CLIENT=sdk` 切换），连接失败自动降级 Mock。MCP 工具一律设为**延迟加载**，不进初始工具列表，减少前缀 token。
- **会话**：`--continue` 恢复历史；否则注入一段“带年龄”的假历史，用低阈值演示完整的四级上下文漏斗，演示后清空。
- **System Prompt 只在启动时构建一次**：这是保证 Prompt Cache 前缀稳定的关键。

---

### 图 2：REPL 交互与快捷命令分发

```mermaid
flowchart TD
    A["You: 用户输入"] --> B{"空 或 exit?"}
    B -- 是 --> B1["关闭所有 MCP 连接, 退出"]
    B -- 否 --> C{"handleQuickTrigger 是否命中?"}
    C -- "sim / 模拟长对话" --> C1["注入 5 轮大工具结果历史"]
    C -- "defend / 执行防线" --> C2["applyDefense 三层防线, 无 LLM"]
    C -- "compact / 执行管线" --> C3["handlePostTurnContext 完整管线"]
    C -- "status / 查看状态" --> C4["消息数, 工具结果数, token 估算"]
    C -- "/context" --> C5["buildContextSnapshot 后渲染矩阵"]
    C -- "/usage" --> C6["renderUsageView 成本面板"]
    C -- "/cache on 或 off" --> C7["setCacheEnabled 切换 Mock 缓存"]
    C1 --> A
    C2 --> A
    C3 --> A
    C4 --> A
    C5 --> A
    C6 --> A
    C7 --> A
    C -- 未命中 --> D["push user 消息, 记录时间戳, TokenTracker 累加, SessionStore 追加"]
    D --> E["agentLoop 执行本回合"]
    E --> F["finally: 本回合新增消息全部写入 SessionStore"]
    F --> G["handlePostTurnContext 回合后治理"]
    G --> H{"有任何清理或压缩发生?"}
    H -- 是 --> H1["打印管线明细"]
    H -- 否 --> H2["只打印当前 token 估算"]
    H1 --> A
    H2 --> A
```

**功能描述：**
- 输入先过**快捷命令表**，命中就本地处理，不消耗模型调用（`/cache` 只影响 Mock 模型）。
- 普通输入走“**写入消息 → agentLoop → 持久化 → 回合后治理**”四步。持久化放在 `finally` 里，即使 agentLoop 抛错，已产生的消息也不会丢。
- 注意：SessionStore 持久化的是**原始消息**，压缩后的 messages 只存在于内存中。

---

### 图 3：Agent Loop 单步执行（核心）

```mermaid
flowchart TD
    S["agentLoop 开始, resetHistory 清空循环检测窗口"] --> A{"step 小于 15?"}
    A -- 否 --> Z1["达到最大步数, 强制停止"]
    A -- 是 --> B["步前防线 prepareContextForModel: 截断 + TTL, 生成本步发给模型的副本"]
    B --> C["registry.toAISDKFormat: 只导出 active 工具"]
    C --> D["streamText: instructions + tools + messages, maxRetries=0"]
    D --> E["消费 stream"]
    E --> E1["text-delta: 实时输出"]
    E --> E2["tool-call: 循环检测 detect"]
    E2 --> E3{"检测结果"}
    E3 -- critical --> E4["标记 shouldBreak"]
    E3 -- warning --> E5["插入系统提醒 user 消息"]
    E3 -- 正常 --> E6["recordCall"]
    E --> E7["tool-result: recordResult 记录结果哈希"]
    E --> F{"流消费出错?"}
    F -- 是 --> F1{"可重试且次数不超过 3?"}
    F1 -- 是 --> F2["指数退避 + 25% 抖动后重试"]
    F2 --> D
    F1 -- 否 --> Z2["抛出错误"]
    F -- 否 --> G["await finalStep 得到 response 与 providerMetadata, await usage"]
    G --> H{"shouldBreak?"}
    H -- 是 --> Z3["循环检测触发, 停止"]
    H -- 否 --> I["response.messages 追加到原始 messages 并打时间戳"]
    I --> J["TokenTracker.updateFromAPI 用真实 inputTokens 校准"]
    J --> K["normalizeUsage 后 UsageTracker.record 计费并写 jsonl"]
    K --> K1{"cacheRead 大于 0?"}
    K1 -- 是 --> K2["打印命中率, 读写量, 本步费用"]
    K1 -- 否 --> L
    K2 --> L["budget.used 累加 input + output"]
    L --> M{"超过 15000 预算?"}
    M -- 是 --> Z4["预算耗尽, 强制停止"]
    M -- 否 --> N{"本步有工具调用?"}
    N -- 否 --> Z5["回合结束"]
    N -- 是 --> A
```

**功能描述：**
- **步前防线**只作用于“发给模型的副本”，原始 `messages` 不被修改，防止单回合内多步工具调用撑爆上下文。
- **重试**包住整个 stream 消费过程（而非单个请求），可重试错误包括 429 / 529 / 408 / 5xx / 网络错误 / AI SDK 的 `No output generated`；退避公式为 `500ms × 2^(n-1)`，上限 30s，再加 ±25% 抖动。
- **循环检测**有三类检测器：`generic_repeat`（同参同结果无进展）、`ping_pong`（A/B 交替）、`global_circuit_breaker`（30 条窗口内同参调用次数）；warning 注入提醒，critical 直接停止。
- **成本追踪**是本章新增点：每步结束后读 `finalStep.providerMetadata` + `result.usage`（符合 v7 规范，没有使用已弃用的 `result.providerMetadata` / `result.response`），归一化成四类 token 后计费并落盘。
- **三重刹车**：最大步数 15、token 预算 15000（跨回合累计）、循环检测熔断。

---

### 图 4：工具系统（注册、延迟加载、并发锁、截断）

```mermaid
flowchart TD
    subgraph REG["注册阶段"]
        R1["内置工具 allTools"] --> R0["ToolRegistry.tools Map"]
        R2["tool_search 元工具"] --> R0
        R3["MCP 工具: 加前缀, shouldDefer=true"] --> R0
    end
    R0 --> A1["getActiveTools: 过滤掉未发现的延迟工具"]
    R0 --> A2["getDeferredToolSummary: 延迟工具名列表"]
    A2 --> P["写进 SYSTEM 的 deferredTools 段"]
    A1 --> T["toAISDKFormat 生成 SDK 工具"]
    T --> X["模型发起 tool-call"]
    X --> Y{"isConcurrencySafe?"}
    Y -- 是 --> Y1["acquireConcurrent 共享锁, 多个只读工具可并行"]
    Y -- 否 --> Y2["acquireExclusive 独占锁, 等待所有共享锁释放"]
    Y1 --> EX["execute 执行"]
    Y2 --> EX
    EX --> TR["truncateResult: 按 maxResultChars 做 Head 60 / Tail 40 截断"]
    TR --> REL["释放锁, drainQueue 唤醒等待者"]
    X -- "调用 tool_search" --> S1["searchTools 精确匹配工具名"]
    S1 --> S2["加入 discoveredTools"]
    S2 --> A1
```

**功能描述：**
- **延迟加载**：MCP 等长尾工具默认不暴露 Schema，只在 System Prompt 里列名字；模型需要时先调 `tool_search`，命中后加入 `discoveredTools`，下一步起出现在工具列表中。
- **读写锁**：只读工具（read_file / grep / glob / web_fetch / MCP 等）走共享锁并行；写工具（write_file / edit_file / bash）走独占锁串行。
- **工具层截断**：每个工具有 `maxResultChars`（read_file 演示值 500，默认 3000），超长结果按头 60% 尾 40% 保留，这是**第一道、也是最常生效的截断**。

---

### 图 5：上下文治理（三层防线 + 四级漏斗）

```mermaid
flowchart TD
    IN["回合结束后的 messages"] --> S1
    subgraph S1["Stage 1: 三层即时防线 applyDefense, 0 LLM 成本"]
        L2a["Layer 2 Pass 1: 单条工具结果超过 maxSingleResult 时 Head 60 / Tail 40 截断"] --> L2b["Layer 2 Pass 2: 总字符超预算时, 从最早的工具结果开始替换为 compacted 占位符"]
        L2b --> L3["Layer 3 TTL: 5 分钟以上软修剪保留首尾各 1500 字符, 10 分钟以上硬清除为 expired 占位符"]
        L3 --> L1["Layer 1: estimateMessageTokens, 字符数除以 4 再乘 1.2"]
    end
    S1 --> Q1{"token 达到 triggerTokens 4000 或 TokenTracker 水位达到 75%?"}
    Q1 -- 否 --> OUT
    Q1 -- 是 --> S2["Stage 2: Microcompact, 只保留最近 3 条白名单工具结果, 其余替换为 cleared"]
    S2 --> Q2{"Stage 3: 二次水位检查, 仍达到 triggerTokens?"}
    Q2 -- 否 --> OUT
    Q2 -- 是 --> S4["Stage 4: LLM 结构化摘要 summarize"]
    S4 --> S4a["保留最近 6 条, 切分点向前对齐到 user 消息边界"]
    S4a --> S4b["早期消息 + 已有摘要交给 LLM, 按五段模板输出"]
    S4b --> S4c["摘要作为首条 user 消息, 后接保留消息"]
    S4c --> S4d["rebaseTimestampsAfterCompaction 重建时间戳索引"]
    S4d --> OUT["更新 state.summary, TokenTracker.resetEstimate, 返回结果"]
```

**功能描述：**
- **成本递增的漏斗**：先用零成本的规则（截断、TTL），再用零成本的数量窗口（Microcompact），最后才用要花钱的 LLM 摘要。
- **错误结果全程受保护**：`isErrorToolMessage` 命中的工具结果在所有层都不被截断、修剪或清理，保留失败现场。
- **边界对齐**：摘要切分点向前对齐到 `user` 消息，避免把 `assistant(tool-call)` 和 `tool(tool-result)` 拆开导致 API 报错。
- **时间戳重建**：timestamps 是“数组下标到时间”的 Map，摘要折叠后下标整体平移，必须重建，否则 TTL 会错位。
- **同一套防线复用两次**：图 3 的“步前防线”（只作用于副本）与这里的“回合后防线”（替换原始数组）。

---

### 图 6：Prompt Cache 模拟与成本追踪（本章重点）

```mermaid
flowchart TD
    subgraph MOCK["Mock 模型 makeUsage"]
        M1["取 system 内容作为前缀"] --> M2{"cacheEnabled 且前缀 token 至少 512?"}
        M2 -- 否 --> M3["前缀全部计入 input, lastPrefixHash 置空"]
        M2 -- 是 --> M4{"前缀哈希等于上次?"}
        M4 -- 是 --> M5["cacheRead = 前缀 token"]
        M4 -- 否 --> M6["cacheWrite = 前缀 token"]
        M5 --> M7["返回 inputTokens, cachedInputTokens, cacheCreationInputTokens"]
        M6 --> M7
        M3 --> M7
    end
    REAL["真实 DeepSeek: 服务端自动前缀缓存"] --> U
    M7 --> U["result.usage + finalStep.providerMetadata"]
    U --> N["normalizeUsage"]
    N --> N1["cacheRead: inputTokenDetails.cacheReadTokens, 兜底 cachedInputTokens, raw, providerMetadata"]
    N --> N2["cacheWrite: inputTokenDetails.cacheWriteTokens, 兜底 Anthropic 字段"]
    N --> N3["input: noCacheTokens, 否则 inputTokens 减 cacheRead"]
    N1 --> C["computeCost: 四类 token 乘以 PRICE_TABLE 单价"]
    N2 --> C
    N3 --> C
    C --> R["UsageTracker.record: 内存 steps + 追加 .usage/today.jsonl"]
    R --> T["totals: 汇总四类 token, hitRate, baselineCost, savedCost"]
    T --> V["/usage 面板: 命中率条, Cost, Without cache, Saved"]
    SW["/cache off"] -. "关闭模拟" .-> M2
```

**功能描述：**
- **Cache 模拟逻辑**：把 system prompt 当作可缓存前缀，第一次见计为写入，之后完全一致计为命中，变化则重新写入；`/cache off` 可让每步都按 miss 计费，直观对比成本差。
- **Usage 规范化**：三级兜底链（v7 标准字段、v5/v6 顶层字段、OpenAI 原始响应或 provider 元数据），使同一套代码能兼容 DeepSeek、OpenAI、Anthropic 与 Mock。
- **成本公式**：

$$
\text{cost} = \frac{\text{input}\cdot p_{in} + \text{output}\cdot p_{out} + \text{cacheRead}\cdot p_{read} + \text{cacheWrite}\cdot p_{write}}{10^6}
$$

- **节省金额** = 假想无缓存成本（所有输入类 token 都按 miss 单价计）减去实际成本。
- **真实数据验证**（`.usage/today.jsonl` 第 6 行，deepseek-flash）：input 249、cacheRead 1024、output 664，成本为 (249×0.30 + 664×1.20 + 1024×0.006) / 10⁶ = \$0.000877644，与记录完全一致；该步输入命中率约 80%，无缓存成本约 \$0.001179，节省约 25.5%（output 占了大头，所以整体节省比例低于命中率）。

---

### 图 7：/context 上下文占用可视化

```mermaid
flowchart LR
    A["SYSTEM 字符数"] --> S["buildContextSnapshot, 按 3.5 字符约 1 token 估算"]
    B["active 工具的 name + description + parameters 字符数"] --> S
    C["Memory, Skills: 当前为 0, 预留"] --> S
    D["messages"] --> S
    S --> E["5 个 slice + 5% autocompact buffer"]
    E --> F["renderContextMatrix: 16x16 共 256 格, 每格约 window/256"]
    E --> G["renderContextLegend: 各类别 token 与百分比"]
    F --> H["矩阵与图例左右拼接输出"]
    G --> H
```

**功能描述：**参考 Claude Code 的 `/context`，按类别（System prompt / System tools / Memory / Skills / Messages）给出上下文占用，彩色 ● 为已用、○ 为空闲、▢ 为自动压缩预留区，便于一眼看出“谁在吃上下文”。启动时会自动渲染一次。

---

## 三、全流程合并总图

```mermaid
flowchart TD
    START["启动 index.ts"] --> INIT_M["选择模型: DeepSeek 或 Mock"]
    INIT_M --> INIT_T["注册内置工具 + tool_search"]
    INIT_T --> INIT_MCP["setupMCP: 真实 MCP 或降级 Mock, 工具延迟加载"]
    INIT_MCP --> INIT_S{"--continue?"}
    INIT_S -- 是 --> RESTORE["恢复会话 JSONL"]
    INIT_S -- 否 --> DEMO["注入模拟历史, 演示四级管线后清空"]
    RESTORE --> SYS["PromptBuilder 一次性构建 SYSTEM, 稳定前缀"]
    DEMO --> SYS
    SYS --> CTXV["启动渲染 /context"]
    CTXV --> ASK["REPL 等待输入"]

    ASK --> QT{"快捷命令?"}
    QT -- "/context" --> VIEW_C["上下文矩阵"]
    QT -- "/usage" --> VIEW_U["成本面板"]
    QT -- "/cache" --> CACHE_SW["切换 Mock 缓存"]
    QT -- "sim / defend / compact / status" --> DEBUG["调试与演示命令"]
    VIEW_C --> ASK
    VIEW_U --> ASK
    CACHE_SW --> ASK
    DEBUG --> ASK

    QT -- 普通输入 --> PUSH["写入 user 消息 + 时间戳 + 持久化"]
    PUSH --> LOOP

    subgraph LOOP["agentLoop 多步循环, 最多 15 步"]
        PRE["步前防线: 截断 + TTL, 作用于副本"] --> CALL["streamText 调用模型"]
        CALL --> STREAM["消费流: 文本输出 / 工具调用 / 工具结果"]
        STREAM --> TOOLS["工具执行: 读写锁 + 结果截断 + tool_search 发现"]
        STREAM --> LD["循环检测: 重复 / 乒乓 / 熔断"]
        CALL -. "可重试错误" .-> RETRY["指数退避重试, 最多 3 次"]
        RETRY -.-> CALL
        STREAM --> POST["追加响应消息, 校准 TokenTracker"]
        POST --> COST["normalizeUsage, 计费, 写 jsonl"]
        COST --> BUD{"预算超限 / 熔断 / 无工具调用?"}
        BUD -- 继续 --> PRE
    end

    BUD -- 结束 --> SAVE["持久化本回合新消息"]
    SAVE --> PIPE

    subgraph PIPE["回合后四级上下文漏斗"]
        P1["Stage 1 三层防线"] --> P2{"超阈值?"}
        P2 -- 是 --> P3["Stage 2 Microcompact"]
        P3 --> P4{"仍超阈值?"}
        P4 -- 是 --> P5["Stage 4 LLM 摘要 + 重建时间戳"]
    end

    P2 -- 否 --> ASK
    P4 -- 否 --> ASK
    P5 --> ASK

    COST -.-> USAGE_DB[(".usage/today.jsonl")]
    SAVE -.-> SESS_DB[(".sessions/default.jsonl")]
    USAGE_DB -.-> VIEW_U
    SYS -. "前缀稳定决定命中率" .-> CALL
```

**功能描述：**
1. **启动阶段**：确定模型、工具与 MCP，恢复或演示会话，一次性构建 System Prompt（稳定前缀是缓存命中的前提），并展示初始上下文占用。
2. **交互阶段**：快捷命令在本地处理（可视化、成本、缓存开关、调试），普通输入进入 Agent 回合。
3. **Agent 回合**：每一步先做零成本防线，再调用模型，流式处理文本与工具调用；工具在读写锁保护下执行并截断结果；循环检测、重试、步数、预算四重保障；每一步都把真实 usage 归一化后计费落盘。
4. **回合后治理**：四级漏斗按“成本由低到高”逐级升级，把上下文控制在阈值内。
5. **数据沉淀**：会话写入 `.sessions/`，用量写入 `.usage/`，后者驱动 `/usage` 面板的命中率与节省金额。

---

## 四、深入分析：亮点与问题

### 4.1 设计亮点

- **零成本优先的上下文治理**：规则手段在前，LLM 摘要兜底，并有二次水位检查，避免无谓的摘要调用。
- **v7 API 使用规范**：`finalStep.response / providerMetadata`、`result.usage`、`inputTokenDetails` 优先，均符合项目内 AI SDK v7 规则。
- **成本可解释**：四类 token 分开计价 + 无缓存基线对比，`/usage` 直接告诉你“缓存帮你省了多少”。
- **离线可演示**：Mock 模型覆盖工具调用、并发、重试、压缩、缓存等全部场景。

### 4.2 发现的问题与风险（按影响排序）

| # | 问题 | 位置 | 影响 | 建议 |
|---|---|---|---|---|
| 1 | **TTL 修剪与 Prompt Cache 相互冲突**：步前防线会随时间改写早期工具结果（5 分钟软修剪、10 分钟硬清除），导致消息前缀变化，真实服务端缓存从被改写的位置开始失效 | `defense.ts` ttlPrune + `agent-loop.ts` 步前防线 | 长对话缓存命中率被动下降 | 修剪结果“一次性固化”到原始 messages（只变一次），或只修剪最近一个缓存断点之后的内容 |
| 2 | **工具列表变化会破坏前缀**：`tool_search` 发现新工具后 `toAISDKFormat()` 输出变化；且 SYSTEM 中的 `toolCount`、`deferredToolSummary` 只在启动时计算，之后与实际不一致 | `tool-registry.ts`、`index.ts` L306-L313 | 真实模型缓存失效；提示内容过时 | 工具定义按稳定顺序输出、把新发现工具追加到末尾；文档说明此权衡 |
| 3 | **Mock 只对 system 做哈希**，注释写的是“system + tools 指纹” | `mock-model.ts` L4、L66 | 模拟结果比真实情况乐观，看不到问题 2 | 把工具 Schema 也纳入 prefixContent |
| 4 | **LLM 摘要调用未计费**：`summarize` 的 `generateText` 用量没有进 UsageTracker；启动演示还会用 300 阈值真实调用一次 | `compressor.ts` L178、`index.ts` L278 | 成本统计偏低；有 Key 时每次启动都花钱 | summarize 返回 usage 并 record；演示只在 Mock 下运行 |
| 5 | **预算跨回合累计且永不重置**，且 input 包含缓存命中部分 | `index.ts` L40、`agent-loop.ts` L172 | 聊几轮后每回合第 1 步就被强制停止 | 按回合重置，或按成本（美元）而非原始 token 设预算 |
| 6 | **`tool_search` 参数 Schema 不合法**：缺 `type: "object"` / `properties`，`require` 拼写错误；返回字段 `desription`、`paramters` 也拼错 | `tool-search.ts` L11-L32 | 真实模型可能无法正确调用该工具 | 改为标准 JSON Schema，`required: ["query"]` |
| 7 | **错误判定正则过宽**：工具输出中只要含 `error`、`timeout` 等字样（如源码文件）就被视为错误结果，永久不清理 | `defense.ts` L19 | 大文件可能永远逃过所有清理 | 由工具执行层显式标记 isError |
| 8 | **压缩结果不持久化**：`--continue` 加载的是完整原始历史，摘要和时间戳都丢失（全部被设为 now，TTL 失效 10 分钟） | `session/store.ts`、`index.ts` L259-L266 | 恢复后首轮上下文偏大 | 持久化 summary 与 compaction 边界、保存原始时间戳 |
| 9 | **配置口径不一致**：TokenTracker 窗口 200K，/context 用 1M；估算系数一处是 ÷4×1.2，一处是 ÷3.5；/context 显示 “Qwen Plus / qwen3-6-plus”，实际是 deepseek-flash；DeepSeek 却读 `DASHSCOPE_API_KEY` | 多处 | 展示误导、易混淆 | 统一模型元信息与窗口配置，改用 `DEEPSEEK_API_KEY` |
| 10 | **Layer 2 阈值形同虚设**：maxSingleResult = 200K 字符、总预算 600K 字符，在 4000 token 的压缩阈值下永远不会触发 | `defense.ts` L100-L103 | 第二层防线实际不生效 | 阈值与 triggerTokens 联动 |
| 11 | 循环检测在 tool-call 事件时运行，但工具已由 SDK 自动执行；warning 提醒插在本步 assistant 消息之前 | `agent-loop.ts` L95-L107 | critical 无法阻止当次执行；消息顺序略怪 | 在 execute 包装层拦截；提醒放在本步响应之后 |
| 12 | 小问题：`README.md` 为空；`package.json` 中多了一个 `"types": "module"` 字段 | 根目录 | 可读性 | 补 README，删除多余字段 |

### 4.3 真实运行数据解读（`.usage/today.jsonl`）

- 共 7 步，前 5 步 cacheRead 为 0（每次 1273 input 全部 miss），第 6、7 步出现 cacheRead = 1024、input 降到 249。
- 这说明真实 DeepSeek 是按固定块（这里是 1024）做前缀缓存，命中需要前缀稳定；累计命中率约 2048 / 8911 ≈ 23%。
- 单步命中时输入成本下降约 77%，但 output 单价是 input 的 4 倍且不能缓存，所以**降本的上限由输出长度决定**。
