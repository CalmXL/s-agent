import { createOpenAI } from "@ai-sdk/openai";
import { type ModelMessage } from "ai";
import "dotenv/config";
import { createInterface } from "node:readline";
import { agentLoop, BudgetState } from "./agent/loop.js";
import { contextCommands } from "./commands/context.js";
import { debugCommands } from "./commands/debug.js";
import { dreamCommands } from "./commands/dream.js";
import { CommandContext, createDispatcher } from "./commands/index.js";
import { memoryCommands } from "./commands/memory.js";
import { ragCommands } from "./commands/rag.js";
import { createSecurityCommands } from "./commands/security.js";
import { createSkillCommands } from "./commands/skill.js";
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
import { ragContext } from "./context/prompt-pipes.js";
import { MemoryStore } from "./memory/store.js";
import { createMockModel } from "./mock-model.js";
import { createDashScopeEmbedder, createMockEmbedder } from "./rag/embedder.js";
import { SqliteVectorStore } from "./rag/sqlite-store.js";
import { SessionStore } from "./session/store.js";
import { SkillLoader } from "./skills/loader.js";
import { allTools, createToolSearchTool } from "./tools/index.js";
import { setupMCP } from "./tools/mcp-setup.js";
import { createMemoryTool } from "./tools/memory-tools.js";
import { createRagTools } from "./tools/rag-tools.js";
import { createSkillTool } from "./tools/skill-tools.js";
import { ToolRegistry } from "./tools/registry.js";
import { UsageTracker } from "./usage/tracker.js";
import { PluginManager } from "./plugins/manager.js";
import { PluginDefinition } from "./plugins/type.js";
import { supabasePlugin } from "./plugins/supabase-plugin.js";
import { createPluginCommands } from "./commands/plugins.js";
import { HookPipeline } from "./security/hook.js";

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

// --- skills ------------------------------------
const skillLoader = new SkillLoader(".");
const loadedSkills = skillLoader.load();
const activeSkills = new Set<string>();
registry.register(createSkillTool(skillLoader, activeSkills));

// --- Plugins -----------------------------------
const pluginManager = new PluginManager(registry);
const availablePlugins = new Map<string, PluginDefinition>([
  ["supabase", supabasePlugin],
]);

// hookPipeline
const hookPipeline = new HookPipeline();

hookPipeline.registerPre('audit-log', (toolName, input) => {
  if (toolName === 'write_file' || toolName === 'edit_file') {
    const path = (input as any)?.path || 'unkonwn';
    console.log(`  [audit] 文件写入操作: ${toolName} → ${path}`);
  }

  return { action: 'allow' }
})

// 示例 Post Hook: 给 bash 输出加时间戳
hookPipeline.registerPost('bash-timestamp', (toolName, _input, output) => {
  if (toolName === 'bash') {
    const timestamp = new Date().toISOString();
    return {
      action: 'modify',
      modifiedOutput: `[${timestamp}]\n${output}`,
    };
  }
  return { action: 'allow' };
});

registry.setHookPipeline(hookPipeline);

// --- Commands ----------------------------------
const dispatch = createDispatcher([
  ...debugCommands,
  ...contextCommands,
  ...memoryCommands,
  ...ragCommands,
  ...dreamCommands,
  ...createSkillCommands(skillLoader, activeSkills),
  ...createPluginCommands(pluginManager, availablePlugins),
  ...createSecurityCommands(registry, hookPipeline),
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
    .pipe("ragContext", ragContext(vectorStore))
    .pipe("skillContext", () => skillLoader.buildPromptSection())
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

  async function runPostTurn() {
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
    // console.log(`  [Token] ~${estimateMessageTokens(messages)} tokens`);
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

  console.log('Super Agent v0.17 — Permissions & Hooks (type "exit" to quit)');
  console.log('快捷命令：');
  console.log('  /role [角色]      — 查看/切换角色 (owner|collaborator|guest)');
  console.log('  /hooks            — 查看 Hook 管线');
  console.log('  /channel          — 查看通道');
  console.log('  /plugin           — 查看插件');
  console.log('  /skill            — 查看 skills');
  console.log('  /memory           — 查看记忆');
  console.log('');
  console.log(`  当前角色: ${role}，可用工具: ${toolCount} 个`);
  console.log(`  Hook: ${hooks.pre.length} 个 pre + ${hooks.post.length} 个 post`);
  console.log('');
  console.log('  试试：');
  console.log('    /role guest        — 切换到 guest，bash 等工具被禁用');
  console.log('    测试bash           — 执行 echo，会触发 post hook 加时间戳');
  console.log('    测试危险命令        — 模型尝试 rm -rf，会被 bash classifier 拦截');
  console.log('');

  console.log("");

  ask();
}

main().catch(console.error);
