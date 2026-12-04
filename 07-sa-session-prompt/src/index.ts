import "dotenv/config";
import { type ModelMessage } from "ai";
import { createOpenAI } from "@ai-sdk/openai";
import { createMockModel } from "./mock-model.js";
import { createInterface } from "node:readline";
import { ToolDefinition, ToolRegistry } from "./tools/tool-registry.js";
import { allTools } from "./tools/index.js";
import { MCPClient, MockMCPClient } from "./tools/mcp-client.js";
import { SDKMCPClient } from "./tools/mcp-sdk-client.js";
import { agentLoop, BudgetState } from "./agent/agent-loop.js";
import { SessionStore } from "./session/store.js";

const budget: BudgetState = { used: 0, limit: 15000 };

const ds = createOpenAI({
  baseURL: "https://api.deepseek.com",
  apiKey: process.env.DASHSCOPE_API_KEY,
});

const model = process.env.DASHSCOPE_API_KEY
  ? ds.chat("deepseek-flash")
  : createMockModel();

const registry = new ToolRegistry();
registry.register(...allTools);

// 注册 tool_search 元工具
const toolSearchTool: ToolDefinition = {
  name: "tool_search",
  description:
    "获取延迟工具的完整定义。传入工具名（从系统提示的延迟工具列表中选取），返回该工具的完整参数 Schema",
  parameters: {
    query: {
      type: "string",
      description:
        '工具名，如 "mcp__github__list_issues"。支持逗号分隔多个工具名',
    },
    require: true,
    additionalProperties: false,
  },
  isConcurrencySafe: true,
  isReadOnly: true,
  execute: async ({ query }: { query: string }) => {
    const result = registry.searchTools(query);

    if (result.length === 0) {
      return `没有匹配到 ${query} 的工具`;
    }

    return result.map((t) => ({
      name: t.name,
      desription: t.description,
      paramters: t.parameters,
    }));
  },
};

registry.register(toolSearchTool);

async function connectMCP() {
  const githubToken = process.env.GITHUB_PERSONAL_ACCESS_TOKEN;

  let canSpawn = true;
  try {
    const { execSync } = await import("node:child_process");
    execSync("echo test", { stdio: "ignore" });
  } catch {
    canSpawn = false;
  }

  if (githubToken && canSpawn) {
    console.log("\n连接 GitHub MCP Server...");
    try {
      const client = new MCPClient(
        "pnpm",
        [
          "--package=zod@3.25.76",
          "--package=@modelcontextprotocol/server-github",
          "dlx",
          "mcp-server-github",
        ],
        { GITHUB_PERSONAL_ACCESS_TOKEN: githubToken },
      );
      const tools = await registry.registerMCPServer("github", client);
      console.log(`  已注册 ${tools.length} 个 MCP 工具`);
      return;
    } catch (err) {
      console.log(
        `  MCP 连接失败: ${err instanceof Error ? err.message : err}`,
      );
      console.log("  降级为 Mock MCP...");
    }
  }

  if (!githubToken) {
    console.log("\n未配置 GITHUB_PERSONAL_ACCESS_TOKEN，使用 Mock MCP");
  }

  const mockClient = new MockMCPClient();
  const tools = await registry.registerMCPServer("github", mockClient);
  console.log(`  已注册 ${tools.length} 个 Mock MCP 工具`);
}

/**
 * 使用官方 @modelcontextprotocol/sdk 连接 MCP Server
 * 流程与 connectMCP 一致：真实连接失败 / 无 token 时降级为 Mock
 */
async function connectMCPWithSDK() {
  const githubToken = process.env.GITHUB_PERSONAL_ACCESS_TOKEN;

  if (githubToken) {
    console.log("\n[SDK] 连接 GitHub MCP Server...");
    try {
      const client = new SDKMCPClient(
        "pnpm",
        [
          "--package=zod@3.25.76",
          "--package=@modelcontextprotocol/server-github",
          "dlx",
          "mcp-server-github",
        ],
        { GITHUB_PERSONAL_ACCESS_TOKEN: githubToken },
      );
      const tools = await registry.registerMCPServer("github", client);
      console.log(`  [SDK] 已注册 ${tools.length} 个 MCP 工具`);
      return;
    } catch (err) {
      console.log(
        `  [SDK] MCP 连接失败: ${err instanceof Error ? err.message : err}`,
      );
      console.log("  降级为 Mock MCP...");
    }
  } else {
    console.log("\n未配置 GITHUB_PERSONAL_ACCESS_TOKEN，使用 Mock MCP");
  }

  const mockClient = new MockMCPClient();
  const tools = await registry.registerMCPServer("github", mockClient);
  console.log(`  已注册 ${tools.length} 个 Mock MCP 工具`);
}

async function main() {
  // MCP_CLIENT=sdk 使用官方 SDK，否则使用手写的 MCPClient
  // if (process.env.MCP_CLIENT === "sdk") {
  //   await connectMCPWithSDK();
  // } else {
  //   await connectMCP();
  // }

  // const allCount = registry.getAll().length;
  // const activeTools = registry.getActiveTool();
  // const estimate = registry.countTokenEstimate();

  // console.log(`\n=== 工具统计 ===`);
  // console.log(`  全部工具: ${allCount} 个`);
  // console.log(`  活跃工具: ${activeTools.length} 个（非延迟）`);
  // console.log(`  延迟工具: ${allCount - activeTools.length} 个`);
  // console.log(
  //   `  Token 估算: ~${estimate.active} (活跃) + ~${estimate.deferred} (延迟)`,
  // );

  const deferredSummary = registry.getDeferredToolSummary();

  const store = new SessionStore();
  const isContinue =
    process.argv.includes("--continue") || process.argv.includes("-c");

  const messages: ModelMessage[] = [];
  if (isContinue) {
    if (store.exists()) {
      const loaded = store.load();
      messages.push(...loaded);
      console.log(`\n已恢复上次对话（共 ${loaded.length} 条消息）`);
    } else {
      console.log("\n未找到历史对话记录，将开始新对话");
    }
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });

  const SYSTEM = `你是 Super Agent，一个有工具调用能力的 AI 助手。
你有内置工具和 MCP 工具可用。
如果你需要的工具不在当前列表中，使用 tool_search 工具搜索可用工具。
回答要简洁直接。${deferredSummary}`;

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
