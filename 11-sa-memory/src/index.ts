import { createOpenAI } from "@ai-sdk/openai";
import { type ModelMessage } from "ai";
import "dotenv/config";
import { createInterface } from "node:readline";
import { agentLoop, BudgetState } from "./agent/agent-loop.js";
import {
  DEFAULT_COMPACTION_CONFIG,
  type CompactionConfig,
} from "./context/compressor.js";
import {
  handlePostTurnContext,
  type ContextState,
} from "./context/context-pipeline.js";
import {
  applyDefense,
  estimateMessageTokens,
  TokenTracker,
} from "./context/defense.js";
import {
  coreRules,
  deferredTools,
  PromptBuilder,
  PromptContext,
  sessionContext,
  toolGuide,
} from "./context/prompt-builder.js";
import { textToolResultOutput } from "./context/tool-result-output.js";
import { createMockModel, setCacheEnabled } from "./mock-model.js";
import { SessionStore } from "./session/store.js";
import { allTools, createToolSearchTool } from "./tools/index.js";
import { setupMCP } from "./tools/mcp-setup.js";
import { ToolRegistry } from "./tools/tool-registry.js";
import { UsageTracker } from "./usage/tracker.js";
import {
  buildContextSnapshot,
  renderContextView,
  renderUsageView,
} from "./context/view.js";

const budget: BudgetState = { used: 0, limit: 15000 };
const tracker = new UsageTracker(".usage/today.jsonl");

const ds = createOpenAI({
  baseURL: "https://api.deepseek.com",
  apiKey: process.env.DASHSCOPE_API_KEY,
});

const model = process.env.DASHSCOPE_API_KEY
  ? ds.chat("deepseek-flash")
  : createMockModel();

const registry = new ToolRegistry();
registry.register(...allTools, createToolSearchTool(registry));

/** Inject fake history with timestamps to demo 3-layer defense + LLM compaction pipeline. */
function injectFakeHistory(
  messages: ModelMessage[],
  timestamps: Map<number, number>,
) {
  const now = Date.now();
  const fakeHistory: Array<{ msg: ModelMessage; ageMs: number }> = [
    // 12 minutes ago — will be hard pruned by Layer 3 TTL
    {
      ageMs: 12 * 60 * 1000,
      msg: { role: "user", content: "帮我看看 package.json" },
    },
    {
      ageMs: 12 * 60 * 1000,
      msg: {
        role: "assistant",
        content: [
          {
            type: "tool-call" as const,
            toolCallId: "old-1",
            toolName: "read_file",
            input: { path: "package.json" },
          },
        ],
      },
    },
    {
      ageMs: 12 * 60 * 1000,
      msg: {
        role: "tool",
        content: [
          {
            type: "tool-result" as const,
            toolCallId: "old-1",
            toolName: "read_file",
            output: textToolResultOutput(
              '{\n  "name": "09b-context-handle",\n  "version": "1.0.0",\n  "type": "module",\n  "scripts": { "start": "tsx src/index.ts" },\n  "dependencies": {\n    "ai": "7.0.184",\n    "@ai-sdk/openai": "4.0.125"\n  }\n}',
            ),
          },
        ],
      },
    },
    {
      ageMs: 12 * 60 * 1000,
      msg: {
        role: "assistant",
        content: [
          {
            type: "text" as const,
            text: "package.json：项目名 09b-context-handle，依赖 ai 和 @ai-sdk/openai。",
          },
        ],
      },
    },

    // 7 minutes ago — will be soft pruned by Layer 3 TTL
    {
      ageMs: 7 * 60 * 1000,
      msg: { role: "user", content: "搜索 src 目录里的 export" },
    },
    {
      ageMs: 7 * 60 * 1000,
      msg: {
        role: "assistant",
        content: [
          {
            type: "tool-call" as const,
            toolCallId: "mid-1",
            toolName: "grep",
            input: { pattern: "export", path: "src" },
          },
        ],
      },
    },
    {
      ageMs: 7 * 60 * 1000,
      msg: {
        role: "tool",
        content: [
          {
            type: "tool-result" as const,
            toolCallId: "mid-1",
            toolName: "grep",
            output: textToolResultOutput(
              "src/tools.ts:1: export const weatherTool\nsrc/tools.ts:20: export const calculatorTool\nsrc/tools.ts:40: export const readFileTool\nsrc/tool-registry.ts:4: export interface ToolDefinition\nsrc/tool-registry.ts:18: export class ToolRegistry\nsrc/agent-loop.ts:7: export async function agentLoop\nsrc/session-store.ts:8: export class SessionStore\nsrc/prompt-builder.ts:12: export class PromptBuilder\nsrc/context/defense.ts:5: export class TokenTracker\nsrc/context/compressor.ts:30: export function microcompact\nsrc/context/compressor.ts:80: export async function summarize",
            ),
          },
        ],
      },
    },
    {
      ageMs: 7 * 60 * 1000,
      msg: {
        role: "assistant",
        content: [
          {
            type: "text" as const,
            text: "src 目录里的主要导出：tools.ts 定义了工具，tool-registry.ts 导出 ToolRegistry，context/defense.ts 与 context/compressor.ts 分别提供防线与压缩能力。",
          },
        ],
      },
    },

    // 1 minute ago — recent context, preserved by TTL
    {
      ageMs: 1 * 60 * 1000,
      msg: { role: "user", content: "读一下 sample-data.txt" },
    },
    {
      ageMs: 1 * 60 * 1000,
      msg: {
        role: "assistant",
        content: [
          {
            type: "tool-call" as const,
            toolCallId: "new-1",
            toolName: "read_file",
            input: { path: "sample-data.txt" },
          },
        ],
      },
    },
    {
      ageMs: 1 * 60 * 1000,
      msg: {
        role: "tool",
        content: [
          {
            type: "tool-result" as const,
            toolCallId: "new-1",
            toolName: "read_file",
            output: textToolResultOutput(
              'Super Agent 工具系统设计文档\n=============================\n\n一、工具注册机制\n每个工具通过 ToolRegistry 统一注册。\n\n二、结果截断策略\nHead/Tail 60/40 分割。\n\n三、并发控制\n读写锁模式。\n\n四、最佳实践\n1. 工具描述要写"什么时候不该用"\n2. 参数描述要具体\n3. 错误信息要对模型友好\n4. 结果格式要结构化',
            ),
          },
        ],
      },
    },
    {
      ageMs: 1 * 60 * 1000,
      msg: {
        role: "assistant",
        content: [
          {
            type: "text" as const,
            text: "sample-data.txt 是工具系统设计文档，包含注册机制、截断策略、并发控制和最佳实践四个部分。",
          },
        ],
      },
    },
  ];

  for (const { msg, ageMs } of fakeHistory) {
    messages.push(msg);
    timestamps.set(messages.length - 1, now - ageMs);
  }
}

function logPipelineResult(
  label: string,
  res: Awaited<ReturnType<typeof handlePostTurnContext>>,
) {
  console.log(`\n=== ${label} ===`);
  console.log(`[处理前] ~${res.beforeTokens} tokens`);
  console.log(
    `[Stage 1: 即时防线] 截断:${res.defense.truncated}, 预算清理:${res.defense.compacted}, 软修剪:${res.defense.softPruned}, 硬清除:${res.defense.hardPruned} → ~${res.afterDefenseTokens} tokens`,
  );
  if (res.microcompacted > 0) {
    console.log(
      `[Stage 2: Microcompact] 清理了 ${res.microcompacted} 个旧工具结果 → ~${res.afterMicrocompactTokens} tokens`,
    );
  }
  if (res.summarizedCount > 0) {
    console.log(
      `[Stage 3: LLM 摘要] 折叠了 ${res.summarizedCount} 条早期消息 → ~${res.finalTokens} tokens`,
    );
    console.log(`[摘要预览] ${res.summary.slice(0, 150)}...`);
  } else {
    console.log(
      `[Stage 3: LLM 摘要] 未触发（已控制在阈值内或保留窗口边界未对齐）`,
    );
  }
  console.log(
    `[处理后] ${res.messages.length} 条消息, ~${res.finalTokens} tokens (共节省 ${res.beforeTokens - res.finalTokens})`,
  );
  console.log("====================\n");
}

async function main() {
  await setupMCP(registry);

  const sessionId = "default";
  const store = new SessionStore();
  const isContinue =
    process.argv.includes("--continue") || process.argv.includes("-c");

  const contextState: ContextState = {
    summary: "",
    timestamps: new Map<number, number>(),
    tracker: new TokenTracker(),
  };

  let messages: ModelMessage[] = [];

  if (isContinue && store.exists()) {
    const loaded = store.load();
    const now = Date.now();
    messages.push(...loaded);
    for (let i = 0; i < messages.length; i++) {
      contextState.timestamps.set(i, now);
    }
    console.log(`\n[Session] 已恢复上次对话（共 ${loaded.length} 条消息）`);
  } else {
    injectFakeHistory(messages, contextState.timestamps);
    console.log(
      `\n[Session] 新会话（已注入 ${messages.length} 条模拟历史，时间跨度 12 分钟）。`,
    );

    // 启动演示：展示四级漏斗（低阈值触发 LLM 摘要）
    const demoConfig: Partial<CompactionConfig> = {
      ...DEFAULT_COMPACTION_CONFIG,
      triggerTokens: 300,
    };
    const demoResult = await handlePostTurnContext(
      model,
      messages,
      contextState,
      {
        compaction: demoConfig,
      },
    );
    messages = demoResult.messages;
    logPipelineResult("四级上下文处理管线演示", demoResult);

    // 清空演示历史，从干净会话开始交互
    messages = [];
    contextState.timestamps.clear();
    contextState.summary = "";
    contextState.tracker.resetEstimate(0);
  }

  const runtimeCompactionConfig: CompactionConfig = {
    ...DEFAULT_COMPACTION_CONFIG,
  };

  const builder = new PromptBuilder()
    .pipe("coreRules", coreRules())
    .pipe("toolGuide", toolGuide())
    .pipe("deferredTools", deferredTools())
    .pipe("sessionContext", sessionContext());

  const promptCtx: PromptContext = {
    toolCount: registry.getActiveTools().length,
    deferredToolSummary: registry.getDeferredToolSummary(),
    sessionMessageCount: messages.length,
    sessionId,
  };

  const SYSTEM = builder.build(promptCtx);
  const rl = createInterface({ input: process.stdin, output: process.stdout });

  async function handleQuickTrigger(cmd: string): Promise<boolean> {
    const now = Date.now();

    if (cmd === "模拟长对话" || cmd === "sim") {
      console.log("\n[模拟] 注入 20 条历史消息（含大量工具结果）...");
      for (let i = 0; i < 5; i++) {
        const age = (20 - i * 4) * 60 * 1000;
        const userIdx = messages.length;
        messages.push({
          role: "user",
          content: `第 ${i + 1} 轮：帮我读文件 file-${i}.ts`,
        });
        contextState.timestamps.set(userIdx, now - age);

        messages.push({
          role: "assistant",
          content: [
            {
              type: "tool-call" as const,
              toolCallId: `sim-${i}`,
              toolName: "read_file",
              input: { path: `file-${i}.ts` },
            },
          ],
        });
        contextState.timestamps.set(userIdx + 1, now - age);

        const bigContent =
          `// file-${i}.ts\n` +
          "export function handler() {\n  // ...\n}\n".repeat(200);
        messages.push({
          role: "tool",
          content: [
            {
              type: "tool-result" as const,
              toolCallId: `sim-${i}`,
              toolName: "read_file",
              output: textToolResultOutput(bigContent),
            },
          ],
        });
        contextState.timestamps.set(userIdx + 2, now - age);

        messages.push({
          role: "assistant",
          content: [
            { type: "text" as const, text: `文件 file-${i}.ts 的内容已读取。` },
          ],
        });
        contextState.timestamps.set(userIdx + 3, now - age);
      }
      const tokens = estimateMessageTokens(messages);
      contextState.tracker.resetEstimate(tokens);
      console.log(`[模拟完成] ${messages.length} 条消息, ~${tokens} tokens\n`);
      return true;
    }

    if (cmd === "执行防线" || cmd === "defend") {
      console.log("\n--- 执行三层即时防线（无 LLM 调用） ---");
      const before = estimateMessageTokens(messages);
      const def = applyDefense(messages, contextState.timestamps);
      messages = def.messages;
      contextState.tracker.resetEstimate(def.tokenEstimate);
      console.log(
        `  [Layer 2] 截断: ${def.truncated} 条, 预算清理: ${def.compacted} 条`,
      );
      console.log(
        `  [Layer 3] 软修剪: ${def.softPruned}, 硬清除: ${def.hardPruned}`,
      );
      console.log(
        `  [结果] ~${before} → ~${def.tokenEstimate} tokens (节省 ${before - def.tokenEstimate})\n`,
      );
      return true;
    }

    if (cmd === "执行管线" || cmd === "compact") {
      const res = await handlePostTurnContext(model, messages, contextState, {
        compaction: runtimeCompactionConfig,
      });
      messages = res.messages;
      logPipelineResult(
        "手动触发完整管线（防线 + Microcompact + LLM 摘要）",
        res,
      );
      return true;
    }

    if (cmd === "查看状态" || cmd === "status") {
      const tokens = estimateMessageTokens(messages);
      const toolMsgs = messages.filter((m) => m.role === "tool").length;
      console.log(
        `\n[状态] ${messages.length} 条消息 (${toolMsgs} 条工具结果), ~${tokens} tokens, 已有摘要: ${contextState.summary ? "是" : "否"}\n`,
      );
      return true;
    }

    if (cmd === "/context" || cmd === "context") {
      const snapshot = buildContextSnapshot({
        modelName: process.env.DASHSCOPE_API_KEY
          ? "Qwen Plus"
          : "Mock Model (开发用)",
        modelId: process.env.DASHSCOPE_API_KEY ? "qwen3-6-plus" : "mock-model",
        windowTokens: 1_000_000,
        systemPromptChars: SYSTEM.length,
        toolDescriptionChars: registry
          .getActiveTools()
          .reduce(
            (a, t) =>
              a +
              t.name.length +
              (t.description?.length || 0) +
              JSON.stringify(t.parameters || {}).length,
            0,
          ),
        memoryChars: 0,
        skillsChars: 0,
        messages,
      });
      console.log(renderContextView(snapshot));
      return true;
    }

    if (cmd === "/usage" || cmd === "usage") {
      console.log(renderUsageView(tracker));
      return true;
    }

    if (cmd === "/cache off" || cmd === "cache off") {
      setCacheEnabled(false);
      console.log(
        "\n  \x1b[38;5;220m⚠ 已关闭 cache 模拟\x1b[0m  接下来每次请求都按 cache miss 计算\n",
      );
      return true;
    }
    if (cmd === "/cache on" || cmd === "cache on") {
      setCacheEnabled(true);
      console.log("\n  \x1b[38;5;36m✓ 已开启 cache 模拟\x1b[0m\n");
      return true;
    }

    return false;
  }

  function ask() {
    rl.question("\nYou: ", async (input) => {
      const trimmed = input.trim();
      if (!trimmed || trimmed === "exit") {
        console.log("Bye!");
        await registry.closeAllMCP();
        rl.close();
        return;
      }

      if (await handleQuickTrigger(trimmed)) {
        ask();
        return;
      }

      const userMsg: ModelMessage = { role: "user", content: trimmed };
      messages.push(userMsg);
      contextState.timestamps.set(messages.length - 1, Date.now());
      contextState.tracker.addMessage(trimmed);
      store.append(userMsg);

      const beforeLen = messages.length;
      try {
        await agentLoop(model, registry, messages, SYSTEM, budget, {
          timestamps: contextState.timestamps,
          tracker: contextState.tracker,
          usageTracker: tracker,
        });
      } finally {
        const newMessages = messages.slice(beforeLen);
        if (newMessages.length > 0) {
          store.appendAll(newMessages);
        }
      }

      // 回合结束后执行四级上下文治理管线：
      // 1. 先做 0 成本的三层防线（截断 + TTL）
      // 2. 超阈值时先用 Microcompact 清理旧工具结果
      // 3. 二次检查仍超限才触发 LLM 摘要，并同步重建 timestamps
      const postResult = await handlePostTurnContext(
        model,
        messages,
        contextState,
        {
          compaction: runtimeCompactionConfig,
        },
      );
      messages = postResult.messages;
      if (
        postResult.defense.truncated > 0 ||
        postResult.defense.softPruned > 0 ||
        postResult.defense.hardPruned > 0 ||
        postResult.microcompacted > 0 ||
        postResult.summarizedCount > 0
      ) {
        logPipelineResult("回合后上下文治理", postResult);
      } else {
        console.log(` [Token] ~${postResult.finalTokens} tokens`);
      }

      ask();
    });
  }

  console.log('Super Agent v0.10 — Cache & Cost (type "exit" to quit)');
  console.log('快捷命令：');
  console.log('  /context    — 终端里看 context 占用矩阵（参考 Claude Code）');
  console.log('  /usage      — 累计 token 用量、cache 命中率、节省金额');
  console.log('  /cache off  — 关闭 cache 模拟，对比开 vs 关的成本差');
  console.log('  /cache on   — 重新开启 cache 模拟');
  console.log('  status      — 当前消息数和 token 估算');


  // 启动时直接秀一次 /context，让用户立刻看到初始上下文构成
  const startupSnapshot = buildContextSnapshot({
    modelName: process.env.DASHSCOPE_API_KEY ? 'Qwen Plus' : 'Mock Model (开发用)',
    modelId: process.env.DASHSCOPE_API_KEY ? 'qwen3-6-plus' : 'mock-model',
    windowTokens: 1_000_000,
    systemPromptChars: SYSTEM.length,
    toolDescriptionChars: registry.getActiveTools().reduce((a, t) => a + t.name.length + (t.description?.length || 0) + JSON.stringify(t.parameters || {}).length, 0),
    memoryChars: 0,
    skillsChars: 0,
    messages,
  });
  console.log(renderContextView(startupSnapshot));

  ask();
}

main().catch(console.error);
