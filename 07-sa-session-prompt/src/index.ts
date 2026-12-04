import "dotenv/config";
import { type ModelMessage } from "ai";
import { createOpenAI } from "@ai-sdk/openai";
import { createMockModel } from "./mock-model.js";
import { createInterface } from "node:readline";
import { ToolRegistry } from "./tools/tool-registry.js";
import { allTools, createToolSearchTool } from "./tools/index.js";
import { setupMCP } from "./tools/mcp-setup.js";
import { agentLoop, BudgetState } from "./agent/agent-loop.js";
import { SessionStore } from "./session/store.js";
import {
  coreRules,
  deferredTools,
  PromptBuilder,
  PromptContext,
  sessionContext,
  toolGuide,
} from "./context/prompt-builder.js";

const budget: BudgetState = { used: 0, limit: 15000 };

const ds = createOpenAI({
  baseURL: "https://api.deepseek.com",
  apiKey: process.env.DASHSCOPE_API_KEY,
});

const model = process.env.DASHSCOPE_API_KEY
  ? ds.chat("deepseek-flash")
  : createMockModel();

const registry = new ToolRegistry();
registry.register(...allTools, createToolSearchTool(registry));

async function main() {
  await setupMCP(registry);

  const sessionId = "default";
  const deferredSummary = registry.getDeferredToolSummary();

  const store = new SessionStore();
  const isContinue =
    process.argv.includes("--continue") || process.argv.includes("-c");

  let messages: ModelMessage[] = [];
  if (isContinue) {
    if (store.exists()) {
      const loaded = store.load();
      messages.push(...loaded);
      console.log(`\n已恢复上次对话（共 ${loaded.length} 条消息）`);
    } else {
      console.log("\n未找到历史对话记录，将开始新对话");
    }
  }

  // Prompt Pipe 组装 system prompt
  const builder = new PromptBuilder()
    .pipe("coreRules", coreRules())
    .pipe("toolGuide", toolGuide())
    .pipe("deferredTools", deferredTools())
    .pipe("sessionContext", sessionContext());

  const promptCtx: PromptContext = {
    toolCount: registry.getActiveTool().length,
    deferredToolSummary: registry.getDeferredToolSummary(),
    sessionMessageCount: messages.length,
    sessionId,
  };

  const SYSTEM = builder.build(promptCtx);

  // Debug: 显示 Prompt Pipe 各模块状态
  builder.debug(promptCtx);

  const rl = createInterface({ input: process.stdin, output: process.stdout });

  function ask() {
    rl.question("\nYou: ", async (input) => {
      const trimmed = input.trim();
      if (!trimmed || trimmed === "exit") {
        console.log("Bye!");
        await registry.closeAllMCP();
        rl.close();
        return;
      }

      const userMsg: ModelMessage = { role: "user", content: trimmed };
      messages.push(userMsg);
      store.append(userMsg);

      const beforeCount = messages.length;
      try {
        await agentLoop(model, registry, messages, SYSTEM, budget);
      } finally {
        const newMessages = messages.slice(beforeCount);
        if (newMessages.length > 0) {
          store.appendAll(newMessages);
        }
      }
      ask();
    });
  }

  console.log('Super Agent v0.7 — Session + Prompt Pipe (type "exit" to quit)');
  console.log("对话会自动保存。用 pnpm run continue 恢复上次对话。\n");
  ask();
}

main().catch(console.error);
