import { type ModelMessage } from "ai";
import "dotenv/config";
import { agentLoop, BudgetState } from "./agent/loop.js";
import { SubAgentRegistry } from "./agents/registry.js";
import { SpawnContext } from "./agents/spawn.js";
import { createAgentCommands } from "./commands/agent.js";
import { contextCommands } from "./commands/context.js";
import { createCronCommands } from "./commands/cron.js";
import { debugCommands } from "./commands/debug.js";
import { dreamCommands } from "./commands/dream.js";
import { CommandContext, createDispatcher } from "./commands/index.js";
import { memoryCommands } from "./commands/memory.js";
import { createPluginCommands } from "./commands/plugins.js";
import { ragCommands } from "./commands/rag.js";
import { createSkillCommands } from "./commands/skill.js";
import { DEFAULT_COMPACTION_CONFIG, type CompactionConfig } from "./context/compressor.js";
import { handlePostTurnContext, type ContextState } from "./context/context-pipeline.js";
import { TokenTracker } from "./context/defense.js";
import { coreRules, deferredTools, PromptBuilder, sessionContext, toolGuide } from "./context/prompt-builder.js";
import { ragContext } from "./context/prompt-pipes.js";
import { CronService } from "./cron/service.js";
import { MemoryStore } from "./memory/store.js";
import { createModel } from "./model.js";
import { PluginManager } from "./plugins/manager.js";
import { supabasePlugin } from "./plugins/supabase-plugin.js";
import { PluginDefinition } from "./plugins/type.js";
import { createDashScopeEmbedder, createMockEmbedder } from "./rag/embedder.js";
import { SqliteVectorStore } from "./rag/sqlite-store.js";
import { HookPipeline } from "./security/hook.js";
import { SessionStore } from "./session/store.js";
import { SkillLoader } from "./skills/loader.js";
import { createInteractiveTerminal } from "./terminal/split-output.js";
import { createCronTool } from "./tools/cron-tool.js";
import { allTools, createToolSearchTool } from "./tools/index.js";
import { setupMCP } from "./tools/mcp-setup.js";
import { createMemoryTool } from "./tools/memory-tools.js";
import { createRagTools } from "./tools/rag-tools.js";
import { ToolRegistry } from "./tools/registry.js";
import { createSkillTool } from "./tools/skill-tools.js";
import { createSpawnTool } from "./tools/spawn-tools.js";
import { UsageTracker } from "./usage/tracker.js";

const budget: BudgetState = { used: 0, limit: 320000 };
const tracker = new UsageTracker(".usage/today.jsonl");

const model = createModel();

// --- Registry ---------------------------------
const registry = new ToolRegistry();
registry.register(...allTools, createToolSearchTool(registry));

// --- Memory ------------------------------------
const memoryStore = new MemoryStore(".");
memoryStore.init();
registry.register(createMemoryTool(memoryStore));

// --- RAG ---------------------------------------
const vectorStore = new SqliteVectorStore();
const embedFn = process.env.EMBED_API_KEY ? createDashScopeEmbedder(process.env.EMBED_API_KEY) : createMockEmbedder();
registry.register(...createRagTools(vectorStore, embedFn));

// 构建 prompt 
const builder = new PromptBuilder()
  .pipe("coreRules", coreRules())
  .pipe("toolGuide", toolGuide())
  .pipe("deferredTools", deferredTools())
  .pipe("memoryContext", () => memoryStore.buildPromptSection())
  .pipe("ragContext", ragContext(vectorStore))
  .pipe("skillContext", () => skillLoader.buildPromptSection())
  .pipe("sessionContext", sessionContext());

// --- skills ------------------------------------
const skillLoader = new SkillLoader(".");
const loadedSkills = skillLoader.load();
const activeSkills = new Set<string>();
registry.register(createSkillTool(skillLoader, activeSkills));

// --- HookPipeline ------------------------------
const hookPipeline = new HookPipeline();

hookPipeline.registerPre("audit-log", (toolName, input) => {
  if (toolName === "write_file" || toolName === "edit_file") {
    const path = (input as any)?.path || "unknown";
    console.log(`  [audit] 文件写入操作: ${toolName} → ${path}`);
  }
  return { action: "allow" };
});

hookPipeline.registerPost("bash-timestamp", (toolName, _input, output) => {
  if (toolName === "bash") {
    const timestamp = new Date().toISOString();
    return { action: "modify", modifiedOutput: `[${timestamp}]\n${output}` };
  }
  return { action: "allow" };
});

registry.setHookPipeline(hookPipeline);

// --- Plugins -----------------------------------
const pluginManager = new PluginManager(registry);
const availablePlugins = new Map<string, PluginDefinition>([["supabase", supabasePlugin]]);

// --- Cron Service ------------------------------
const cronService = new CronService(".");
registry.register(createCronTool(cronService, () => registry.getRole()));

// --- Sub-Agent ---------------------------------
const agentRegistry = new SubAgentRegistry({
  maxSpawnDepth: 1,
  maxConcurrent: 3
});

function getSpawnCtx (): SpawnContext {
  return {
    model,
    registry,
    agentRegistry,
    buildSystem: () => builder.build(makePromptCtx()),
    currentDepth: 0
  }
}

registry.register(createSpawnTool(agentRegistry, getSpawnCtx));

// --- Commands ----------------------------------
const dispatch = createDispatcher([
  ...debugCommands,
  ...contextCommands,
  ...memoryCommands,
  ...ragCommands,
  ...dreamCommands,
  ...createSkillCommands(skillLoader, activeSkills),
  ...createPluginCommands(pluginManager, availablePlugins),
  ...createCronCommands(cronService),
  ...createAgentCommands(agentRegistry)
]);

function makePromptCtx() {
  return {
    toolCount: registry.getActiveTools().length,
    deferredToolSummary: registry.getDeferredToolSummary(),
    sessionMessageCount: 0,
    sessionId: "default",
  };
}

async function main() {
  await setupMCP(registry);

  cronService.load();
  cronService.setExecutor({
    runAgentPrompt: async (prompt, _timeout, options) => {
      const taskRole = options?.role ?? "guest";
      return registry.runWithRole(taskRole, async () => {
        const cronMessages: ModelMessage[] = [{ role: "user", content: prompt }];
        const currentSystem = builder.build(makePromptCtx());
        await agentLoop(model, registry, cronMessages, currentSystem, budget, {
          timestamps: new Map<number, number>(),
          usageTracker: tracker,
          abortSignal: options?.signal,
        });
        const lastMsg = cronMessages[cronMessages.length - 1];
        if (!lastMsg) return "(无输出)";
        if (typeof lastMsg.content === "string") return lastMsg.content;
        if (Array.isArray(lastMsg.content)) {
          return (
            lastMsg.content
              .filter((p: any) => p.type === "text")
              .map((p: any) => p.text)
              .join("") || "(无输出)"
          );
        }
        return String(lastMsg.content);
      });
    },
    notify: (message) => {
      console.log(`\n${message}`);
    },
  });
  const cronJobs = cronService.list();
  const enabledCronJobs = cronJobs.filter((j) => j.config.enabled).length;
  console.log(
    `  Cron: ${cronJobs.length} 个任务已加载（${enabledCronJobs} 个已启用）`,
  );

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



  // builder 等依赖初始化完成后再启动调度，避免定时任务在启动阶段访问未初始化变量
  cronService.start();

  const terminal = createInteractiveTerminal();
  const rl = terminal.rl;

  async function runPostTurn() {
    // 回合结束后执行四级上下文治理管线：
    // 1. 先做 0 成本的三层防线（截断 + TTL）
    // 2. 超阈值时先用 Microcompact 清理旧工具结果
    // 3. 二次检查仍超限才触发 LLM 摘要，并同步重建 timestamps
    const postResult = await handlePostTurnContext(model, messages, contextState, {
      compaction: runtimeCompactionConfig,
    });
    messages = postResult.messages;
    // console.log(`  [Token] ~${estimateMessageTokens(messages)} tokens`);
  }

  function ask() {
    terminal.beginPrompt();
    rl.question("\nYou: ", async (input) => {
      terminal.endPrompt();
      const trimmed = input.trim();
      if (!trimmed || trimmed === "exit") {
        console.log("Bye!");
        await registry.closeAllMCP();
        terminal.restore();
        rl.close();
        return;
      }

      const ctx: CommandContext = {
        messages,
        timestamps: contextState.timestamps,
        registry,
        builder,
        budget,
        tracker,
        tokenTracker: contextState.tracker,
        sessionStore: store,
        model,
        makePromptCtx,
        ask,
        runPostTurn,
        memoryStore,
        vectorStore,
        skillLoader,
        activeSkills,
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

      await runPostTurn();
      ask();
    });
  }

  const role = registry.getRole();
  const toolCount = registry.getActiveTools().length;
  const hooks = hookPipeline.list();

  console.log('Super Agent v0.19 — Sub Agent (type "exit" to quit)');
  console.log("快捷命令：");
  console.log('  /agents           — 查看子 Agent 记录');
  console.log(`  当前角色: ${role}，可用工具: ${toolCount} 个`);
  console.log(`  Hook: ${hooks.pre.length} 个 pre + ${hooks.post.length} 个 post`);
  console.log(`  Cron: ${cronJobs.length} 个定时任务`);
  console.log(
    `  Sub-Agent: 最大深度 ${agentRegistry.getConfig().maxSpawnDepth}，最大并发 ${agentRegistry.getConfig().maxConcurrent}`,
  );
  console.log('');
  console.log('  试试：');
  console.log('    帮我对比 Hono、Fastify 和 Express 的性能和生态');
  console.log('    /agents       — 查看子 Agent 执行记录');
  console.log('');

  ask();
}

main().catch(console.error);
