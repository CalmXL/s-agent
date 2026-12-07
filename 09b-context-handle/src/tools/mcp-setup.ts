import { execSync } from "node:child_process";
import type { ToolRegistry } from "./tool-registry.js";
import { MCPClient, MockMCPClient } from "./mcp-client.js";
import { SDKMCPClient } from "./mcp-sdk-client.js";

const GITHUB_MCP_COMMAND = "pnpm";
const GITHUB_MCP_ARGS = [
  "--package=zod@3.25.76",
  "--package=@modelcontextprotocol/server-github",
  "dlx",
  "mcp-server-github",
];

function canSpawnProcess(): boolean {
  try {
    execSync("echo test", { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

async function registerMockGitHubMCP(registry: ToolRegistry): Promise<void> {
  const mockClient = new MockMCPClient();
  const tools = await registry.registerMCPServer("github", mockClient);
  console.log(`  已注册 ${tools.length} 个 Mock MCP 工具`);
}

/**
 * 连接 GitHub MCP Server，并在无 token 或连接失败时降级为 Mock MCP。
 */
export async function connectMCP(
  registry: ToolRegistry,
  useSDK = false,
): Promise<void> {
  const githubToken = process.env.GITHUB_PERSONAL_ACCESS_TOKEN;
  const prefix = useSDK ? "[SDK] " : "";
  const canConnect = Boolean(githubToken) && (useSDK || canSpawnProcess());

  if (githubToken && canConnect) {
    console.log(`\n${prefix}连接 GitHub MCP Server...`);
    try {
      const env = { GITHUB_PERSONAL_ACCESS_TOKEN: githubToken };
      const client = useSDK
        ? new SDKMCPClient(GITHUB_MCP_COMMAND, GITHUB_MCP_ARGS, env)
        : new MCPClient(GITHUB_MCP_COMMAND, GITHUB_MCP_ARGS, env);
      const tools = await registry.registerMCPServer("github", client);
      console.log(`  ${prefix}已注册 ${tools.length} 个 MCP 工具`);
      return;
    } catch (err) {
      console.log(
        `  ${prefix}MCP 连接失败: ${err instanceof Error ? err.message : err}`,
      );
      console.log("  降级为 Mock MCP...");
    }
  } else if (!githubToken) {
    console.log("\n未配置 GITHUB_PERSONAL_ACCESS_TOKEN，使用 Mock MCP");
  }

  await registerMockGitHubMCP(registry);
}

/**
 * 根据环境变量 MCP_CLIENT 选择官方 SDK 或手写 MCPClient 初始化 MCP。
 */
export async function setupMCP(registry: ToolRegistry): Promise<void> {
  const useSDK = process.env.MCP_CLIENT === "sdk";
  await connectMCP(registry, useSDK);
}
