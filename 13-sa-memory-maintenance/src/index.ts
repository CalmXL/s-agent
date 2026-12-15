import { createOpenAI } from "@ai-sdk/openai";
import { type ModelMessage } from "ai";
import "dotenv/config";
import { createInterface } from "node:readline";
import { agentLoop, BudgetState } from "./agent/agent-loop.js";
import { contextCommands } from "./commands/context.js";
import { debugCommands } from "./commands/debug.js";
import { CommandContext, createDispatcher } from "./commands/index.js";
import { memoryCommands } from "./commands/memory.js";
import {
  DEFAULT_COMPACTION_CONFIG,
  type CompactionConfig,
} from "./context/compressor.js";
import {
  handlePostTurnContext,
  type ContextState,
} from "./context/context-pipeline.js";
import { estimateMessageTokens, TokenTracker } from "./context/defense.js";
import {
  coreRules,
  deferredTools,
  PromptBuilder,
  sessionContext,
  toolGuide,
} from "./context/prompt-builder.js";
import { MemoryStore } from "./memory/store.js";
import { createMockModel } from "./mock-model.js";
import { SessionStore } from "./session/store.js";
import { allTools, createToolSearchTool } from "./tools/index.js";
import { setupMCP } from "./tools/mcp-setup.js";
import { createMemoryTool } from "./tools/memory-tools.js";
import { ToolRegistry } from "./tools/tool-registry.js";
import { UsageTracker } from "./usage/tracker.js";
import {
  createDashScopeEmbedder,
  createMockEmbedder,
  embed,
} from "./rag/embedder.js";
import { createRagTools } from "./tools/rag-tools.js";
import { chunkDocument } from "./rag/chunker.js";
import fs from "node:fs";
import { SqliteVectorStore } from "./rag/sqlite-store.js";
import { ragCommands } from "./commands/rag.js";

const budget: BudgetState = { used: 0, limit: 320000 };
const tracker = new UsageTracker(".usage/today.jsonl");

const ds = createOpenAI({
  baseURL: "https://api.deepseek.com",
  apiKey: process.env.DASHSCOPE_API_KEY,
});

const model = process.env.DASHSCOPE_API_KEY
  ? ds.chat("deepseek-flash")
  : createMockModel();

// --- Registry ---------------------------------
const registry = new ToolRegistry();
registry.register(...allTools, createToolSearchTool(registry));

// --- Memory ------------------------------------
const memoryStore = new MemoryStore(".");
memoryStore.init();
registry.register(createMemoryTool(memoryStore));

// --- RAG ---------------------------------------
const vectorStore = new SqliteVectorStore();
const embedFn = process.env.EMBED_API_KEY
  ? createDashScopeEmbedder(process.env.EMBED_API_KEY)
  : createMockEmbedder();
registry.register(...createRagTools(vectorStore, embedFn));

// --- Commands ----------------------------------
const dispatch = createDispatcher([
  ...debugCommands,
  ...contextCommands,
  ...memoryCommands,
  ...ragCommands,
]);

async function main() {
  await setupMCP(registry);

  const store = new SessionStore("default");
  let messages: ModelMessage[] = [];

  const contextState: ContextState = {
    summary: "",
    timestamps: new Map<number, number>(),
    tracker: new TokenTracker(),
  };

  const runtimeCompactionConfig: CompactionConfig = {
    ...DEFAULT_COMPACTION_CONFIG,
  };

  const builder = new PromptBuilder()
    .pipe("coreRules", coreRules())
    .pipe("toolGuide", toolGuide())
    .pipe("deferredTools", deferredTools())
    .pipe("memoryContext", () => memoryStore.buildPromptSection())
    .pipe("sessionContext", sessionContext());

  const rl = createInterface({ input: process.stdin, output: process.stdout });

  function makePromptCtx() {
    return {
      toolCount: registry.getActiveTools().length,
      deferredToolSummary: registry.getDeferredToolSummary(),
      sessionMessageCount: messages.length,
      sessionId: "default",
    };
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

      const ctx: CommandContext = {
        messages,
        timestamps: contextState.timestamps,
        registry,
        builder,
        tracker,
        sessionStore: store,
        model,
        makePromptCtx,
        ask,
        memoryStore,
        vectorStore,
      };

      const handled = dispatch(trimmed, ctx);
      if (handled === "async") return;
      if (handled) {
        ask();
        return;
      }

      const userMsg: ModelMessage = { role: "user", content: trimmed };
      messages.push(userMsg);
      contextState.timestamps.set(messages.length - 1, Date.now());
      contextState.tracker.addMessage(trimmed);
      store.append(userMsg);

      const beforeLen = messages.length;
      const currentSystem = builder.build(makePromptCtx());
      try {
        await agentLoop(model, registry, messages, currentSystem, budget, {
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

      console.log(`  [Token] ~${estimateMessageTokens(messages)} tokens`);
      ask();
    });
  }

  console.log('Super Agent v0.13 — MEMORY MAINTENANCE (type "exit" to quit)');
  console.log("快捷命令：");
  console.log("  ingest <path>   — 导入文档到知识��");
  console.log("  /rag            — 查看知识库状态");
  console.log("  /memory         — 查看记忆");
  console.log("  /context        — context 占用矩阵");
  console.log("  status          — 当前状态");
  console.log("");

  // if (fs.existsSync("docs")) {
  //   const files = fs.readdirSync("docs").filter((f) => f.endsWith(".md"));
  //   if (files.length > 0) {
  //     console.log(`  发现 ${files.length} 个文档，自动导入知识库...`);
  //     for (const f of files) {
  //       const path = `docs/${f}`;
  //       const text = fs.readFileSync(path, "utf-8");
  //       const chunks = chunkDocument(path, text);
  //       const embeddings = await embed(
  //         embedFn,
  //         chunks.map((c) => c.text),
  //       );
  //       vectorStore.addBatch(
  //         chunks.map((c, i) => ({ chunk: c, embedding: embeddings[i] })),
  //       );
  //       console.log(`    ${f} → ${chunks.length} 个片段`);
  //     }
  //     console.log(`  知识库就绪，共 ${vectorStore.size()} 个片段\n`);
  //   }
  // }

  ask();
}

main().catch(console.error);
