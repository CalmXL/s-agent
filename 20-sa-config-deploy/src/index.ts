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
import { createSecurityCommands } from "./commands/security.js";
import { createSkillCommands } from "./commands/skill.js";
import { runInit } from "./config/init.js";
import { loadConfig } from "./config/loader.js";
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

async function main() {
  if (process.argv.includes("init") || process.argv.includes("--init")) {
    await runInit();
    return;
  }

  const config = loadConfig();

  const budget: BudgetState = { used: 0, limit: 320000 };
  const tracker = new UsageTracker(config.usage.trackingFile);
  const model = createModel(config.model);

  // --- Registry ---------------------------------
  const registry = new ToolRegistry();
  registry.setRole(config.security.defaultRole);
  registry.register(...allTools, createToolSearchTool(registry));

  // --- Memory ------------------------------------
  const memoryStore = new MemoryStore(config.memory.dataDir);
  memoryStore.init();
  registry.register(createMemoryTool(memoryStore));

  // --- RAG ---------------------------------------
  let vectorStore: SqliteVectorStore | undefined;
  if (config.rag.enabled) {
    vectorStore = new SqliteVectorStore(config.rag.dbPath);
    const embedFn = process.env.EMBED_API_KEY
      ? createDashScopeEmbedder(process.env.EMBED_API_KEY)
      : createMockEmbedder();
    registry.register(...createRagTools(vectorStore, embedFn));
  }

  // --- Skills ------------------------------------
  const skillLoader = new SkillLoader(".");
  skillLoader.load();
  const activeSkills = new Set<string>();
  registry.register(createSkillTool(skillLoader, activeSkills));

  // 构建 prompt
  const builder = new PromptBuilder()
    .pipe("coreRules", coreRules())
    .pipe("toolGuide", toolGuide())
    .pipe("deferredTools", deferredTools())
    .pipe("memoryContext", () => memoryStore.buildPromptSection());

  if (vectorStore) {
    builder.pipe("ragContext", ragContext(vectorStore));
  }

  builder
    .pipe("skillContext", () => skillLoader.buildPromptSection())
    .pipe("sessionContext", sessionContext());

  // --- HookPipeline ------------------------------
  const hookPipeline = new HookPipeline();

  if (config.security.auditLog) {
    hookPipeline.registerPre("audit-log", (toolName, input) => {
      if (toolName === "write_file" || toolName === "edit_file") {
        const path = (input as any)?.path || "unknown";
        console.log(`  [audit] 文件写入操作: ${toolName} → ${path}`);
      }
      return { action: "allow" };
    });
  }

  if (config.security.bashTimestamp) {
    hookPipeline.registerPost("bash-timestamp", (toolName, _input, output) => {
      if (toolName === "bash") {
        const timestamp = new Date().toISOString();
        return { action: "modify", modifiedOutput: `[${timestamp}]\n${output}` };
      }
      return { action: "allow" };
    });
  }

  registry.setHookPipeline(hookPipeline);

  // --- Plugins -----------------------------------
  const pluginManager = new PluginManager(registry);
  const availablePlugins = new Map<string, PluginDefinition>([["supabase", supabasePlugin]]);

  for (const pluginCfg of config.plugins) {
    if (!pluginCfg.enabled) continue;
    const def = availablePlugins.get(pluginCfg.name);
    if (!def) {
      console.warn(`  ⚠ 配置中的插件 "${pluginCfg.name}" 未注册，已跳过`);
      continue;
    }
    try {
      await pluginManager.load(def, pluginCfg.config);
    } catch (err) {
      console.warn(
        `  ⚠ 自动加载插件 "${pluginCfg.name}" 失败: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  // --- Cron Service ------------------------------
  const cronService = new CronService(config.cron.dataDir);
  if (config.cron.enabled) {
    registry.register(createCronTool(cronService, () => registry.getRole()));
  }

  // --- Sub-Agent ---------------------------------
  const agentRegistry = new SubAgentRegistry(config.agents);

  function makePromptCtx() {
    return {
      toolCount: registry.getActiveTools().length,
      deferredToolSummary: registry.getDeferredToolSummary(),
      sessionMessageCount: messages.length,
      sessionId: config.session.id,
    };
  }

  function getSpawnCtx(): SpawnContext {
    return {
      model,
      registry,
      agentRegistry,
      buildSystem: () => builder.build(makePromptCtx()),
      currentDepth: 0,
    };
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
    ...createAgentCommands(agentRegistry),
    ...createSecurityCommands(registry, hookPipeline),
  ]);

  await setupMCP(registry);

  if (config.cron.enabled) {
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
  }

  const store = new SessionStore(config.session.id);
  let messages: ModelMessage[] = [];
  if (process.argv.includes("--continue") && store.exists()) {
    messages = store.load();
    console.log(`  Session: 已从 "${config.session.id}" 恢复 ${messages.length} 条历史消息`);
  }

  const contextState: ContextState = {
    summary: "",
    timestamps: new Map<number, number>(),
    tracker: new TokenTracker(),
  };

  const runtimeCompactionConfig: CompactionConfig = {
    ...DEFAULT_COMPACTION_CONFIG,
  };

  // builder 等依赖初始化完成后再启动调度，避免定时任务在启动阶段访问未初始化变量
  if (config.cron.enabled) {
    cronService.start();
  }

  const terminal = createInteractiveTerminal();
  const rl = terminal.rl;

  async function runPostTurn() {
    const postResult = await handlePostTurnContext(model, messages, contextState, {
      compaction: runtimeCompactionConfig,
    });
    messages = postResult.messages;
  }

  function ask() {
    terminal.beginPrompt();
    rl.question("\nYou: ", async (input) => {
      terminal.endPrompt();
      const trimmed = input.trim();
      if (!trimmed || trimmed === "exit") {
        console.log("Bye!");
        cronService.stop();
        await pluginManager.unloadAll();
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
  const loadedPlugins = pluginManager.list().map((p) => p.name);
  const hooks = hookPipeline.list();

  console.log('\nSuper Agent v0.20 — Config Deploy (type "exit" to quit)');
  console.log(`  模型: ${config.model.provider} / ${config.model.name}`);
  console.log(`  角色: ${role} | 可用工具: ${toolCount} | Hooks: ${hooks.pre.length + hooks.post.length}`);
  console.log(
    `  子 Agent: 并发 ${config.agents.maxConcurrent} / 深度 ${config.agents.maxSpawnDepth} / 超时 ${config.agents.defaultTimeout}ms`,
  );
  console.log(
    `  功能: RAG=${config.rag.enabled ? "开" : "关"} | Cron=${config.cron.enabled ? "开" : "关"} | 插件=[${loadedPlugins.join(", ") || "无"}] | 会话=${config.session.id}`,
  );
  console.log("  快捷命令: /role /hooks /plugins /rag /cron /agent /memory /context /debug\n");

  ask();
}

main().catch(console.error);
