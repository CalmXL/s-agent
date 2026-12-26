import { jsonSchema } from "ai";
import { AsyncLocalStorage } from "node:async_hooks";
import { resolve, sep } from "node:path";
import { classifyBashCommand } from "../security/bash-classifier.js";
import { HookPipeline } from "../security/hook.js";
import { canUseTool, Role } from "../security/roles.js";
import { MCPClient, MockMCPClient } from "./mcp-client.js";
import { SDKMCPClient } from "./mcp-sdk-client.js";

type AnyMCPClient = MCPClient | MockMCPClient | SDKMCPClient;

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  isConcurrencySafe?: boolean;
  isReadOnly?: boolean;
  maxResultChars?: number;
  execute: (input: any) => Promise<unknown>;
  profile?: string[];
  // 是否延迟加载
  shouldDefer?: boolean;
  // 搜索提示词
  searchHint?: string;
}

const DEFAULT_MAX_RESULT_CHARS = 3000;

export class ToolRegistry {
  private tools = new Map<string, ToolDefinition>();
  private mcpClients: Array<MCPClient | MockMCPClient> = [];

  // 三个状态变量构成一把读写锁
  private exclusiveLock = false; // 当前是否有独占锁持有者
  private concurrentCount = 0; // 当前共享锁持有数
  private waitQueue: Array<() => void> = []; // 阻塞等待中的 resolve 函数

  private activeProfile: string = "full";
  private discoveredTools = new Set<string>();
  private currentRole: Role = "owner";
  private roleStorage = new AsyncLocalStorage<Role>();
  private hookPipeline?: HookPipeline;
  private workspaceDir: string;
  private cronDataDir: string;

  constructor(options?: { workspaceDir?: string; cronDataDir?: string }) {
    this.workspaceDir = options?.workspaceDir ?? process.cwd();
    this.cronDataDir = options?.cronDataDir ?? this.workspaceDir;
  }

  register(...tools: ToolDefinition[]): void {
    for (const tool of tools) {
      this.tools.set(tool.name, tool);
    }
  }

  unregister(name: string): boolean {
    this.discoveredTools.delete(name);
    return this.tools.delete(name);
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  getAll(): ToolDefinition[] {
    return Array.from(this.tools.values());
  }

  // 获取共享锁：只要没人独占就能拿，多个只读工具可以同时持有
  private async acquireConcurrent(): Promise<void> {
    while (this.exclusiveLock) {
      await new Promise<void>((r) => this.waitQueue.push(r));
    }
    this.concurrentCount++;
  }

  private releaseConcurrent(): void {
    this.concurrentCount--;
    if (this.concurrentCount === 0) this.drainQueue();
  }

  // 获取独占锁：必须等所有共享锁释放、且没人持独占
  private async acquireExclusive(): Promise<void> {
    while (this.exclusiveLock || this.concurrentCount > 0) {
      await new Promise<void>((r) => this.waitQueue.push(r));
    }
    this.exclusiveLock = true;
  }

  private releaseExclusive(): void {
    this.exclusiveLock = false;
    this.drainQueue();
  }

  // 锁释放时把等待队列全唤醒，让它们重新去抢锁
  private drainQueue(): void {
    const waiting = this.waitQueue.splice(0);
    for (const resolve of waiting) resolve();
  }

  setHookPipeline(pipeline: HookPipeline) {
    this.hookPipeline = pipeline;
  }

  // 把我们自定义的 ToolDefinition -> Vercel AI SDK 的工具
  toAISDKFormat(): Record<string, any> {
    const result: Record<string, any> = {};
    const activeTools = this.getActiveTools();

    for (const tool of activeTools) {
      const maxChars = tool.maxResultChars;
      const executeFn = tool.execute;
      const isSafe = tool.isConcurrencySafe === true;
      const registry = this;

      const toolName = tool.name;
      const hookPipeline = registry.hookPipeline;
      const generationRole = registry.getRole();

      result[tool.name] = {
        description: tool.description,
        inputSchema: jsonSchema(tool.parameters as any),
        execute: async (input: any) => {
          // 角色在工具生成时已固定，执行前再次校验，防止角色切换或作用域丢失导致越权
          if (!canUseTool(generationRole, toolName)) {
            return `[拒绝执行] 当前角色 ${generationRole} 无权使用工具 ${toolName}`;
          }
          if (
            (toolName === "write_file" || toolName === "edit_file") &&
            registry.isCronStorePath(input?.path)
          ) {
            return `[拒绝执行] 禁止通过文件工具修改 .cron 存储，请使用受控的 cron 管理接口`;
          }

          // bash 风险检测
          if (toolName === "bash" && input?.commands) {
            const risk = classifyBashCommand(input.command);
            if (risk.level === "dangerous") {
              return `[拒绝执行] 检测到危险操作: ${risk.reason}\n命令: ${input.command}`;
            }
            if (risk.level === "moderate") {
              console.log(`  [安全] ⚠ ${risk.reason}: ${input.command}`);
            }
          }

          // 工具执行前管线
          if (hookPipeline) {
            const preResult = await hookPipeline.runPre(toolName, input);
            if (preResult.action === "block") {
              return `[Hook 拦截] ${preResult.reason || "操作被阻止"}`;
            }
            if (preResult.action === "modify" && preResult.modifiedInput !== undefined) {
              input = preResult.modifiedInput;
            }
          }

          if (isSafe) {
            await registry.acquireConcurrent();
          } else {
            await registry.acquireExclusive();
          }
          try {
            const raw = await executeFn(input);
            const text = typeof raw === "string" ? raw : JSON.stringify(raw, null, 2);

            let output = truncateResult(text, maxChars);

            // 工具执行后管线
            if (hookPipeline) {
              const postResult = await hookPipeline.runPost(toolName, input, output);
              if ((await postResult).modifiedOutput !== output) {
                output = String(postResult.modifiedOutput);
              }
            }

            return output;
          } finally {
            if (isSafe) {
              registry.releaseConcurrent();
            } else {
              registry.releaseExclusive();
            }
          }
        },
      };
    }

    // console.log(`当前注册的工具为: ${Object.keys(result).join(", ")}`);
    return result;
  }

  toAISDKFormatUnlocked(excludeTools?: Set<string>): Record<string, any> {
    const result: Record<string, any> = {};
    const activeTools = this.getActiveTools()
      .filter(t => !excludeTools || !excludeTools.has(t.name));

    for (const tool of activeTools) {
      const maxChars = tool.maxResultChars;
      const executeFn = tool.execute;
      result[tool.name] = {
        description: tool.description,
        inputSchema: jsonSchema(tool.parameters as any),
        execute: async (input: any) => {
          const raw = await executeFn(input);
          const text = typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2);
          return truncateResult(text, maxChars);
        },
      };
    }
    return result;
  }

  async registerMCPServer(serverName: string, client: AnyMCPClient): Promise<string[]> {
    await client.connect();
    this.mcpClients.push(client);

    const tools = await client.listTools();
    const registered: string[] = [];

    for (const tool of tools) {
      const prefixedName = `mcp__${serverName}__${tool.name}`;
      if (this.tools.has(prefixedName)) continue;

      const toolClient = client;
      const originName = tool.name;

      this.register({
        name: prefixedName,
        description: tool.description,
        parameters: tool.inputSchema as Record<string, unknown>,
        isConcurrencySafe: true,
        isReadOnly: true,
        maxResultChars: 3000,
        shouldDefer: true,
        execute: async (input: any) => {
          return toolClient.callTool(originName, input);
        },
      });

      registered.push(prefixedName);
    }

    return registered;
  }

  async closeAllMCP(): Promise<void> {
    for (const tool of this.mcpClients) {
      await tool.close();
    }

    this.mcpClients = [];
  }

  setProfile(profile: string): void {
    this.activeProfile = profile;
  }

  getProfile(): string {
    return this.activeProfile;
  }

  setRole(role: Role): void {
    this.currentRole = role;
  }

  getRole(): Role {
    return this.roleStorage.getStore() ?? this.currentRole;
  }

  runWithRole<T>(role: Role, fn: () => T): T {
    return this.roleStorage.run(role, fn);
  }

  private isCronStorePath(path: unknown): boolean {
    if (typeof path !== "string" || !path.trim()) return false;
    const cronDir = resolve(this.cronDataDir, ".cron");
    const target = resolve(this.workspaceDir, path);
    const normalize = (p: string) =>
      process.platform === "win32" ? p.toLowerCase() : p;
    const normalizedTarget = normalize(target);
    const normalizedDir = normalize(cronDir);
    return (
      normalizedTarget === normalizedDir ||
      normalizedTarget.startsWith(normalizedDir + sep)
    );
  }

  searchTools(query: string): ToolDefinition[] {
    const q = query.trim();
    const results: ToolDefinition[] = [];

    const names = q.includes(",")
      ? q
          .split(",")
          .map((n) => n.trim())
          .filter(Boolean)
      : [q];

    for (const name of names) {
      const tool = this.tools.get(name);

      if (tool && tool.name !== "tool_search") {
        results.push(tool);
        this.discoveredTools.add(tool.name);
      }
    }

    return results;
  }

  getActiveTools(): ToolDefinition[] {
    return this.getAll().filter((tool) => {
      if (tool.profile && !tool.profile.includes(this.activeProfile)) {
        return false;
      }

      if (tool.shouldDefer && !this.discoveredTools.has(tool.name)) {
        return false;
      }

      if (!canUseTool(this.getRole(), tool.name)) {
        return false;
      }

      return true;
    });
  }

  countTokenEstimate(): { active: number; deferred: number; total: number } {
    let active = 0;
    let deferred = 0;

    for (const tool of this.tools.values()) {
      const schemaSize = JSON.stringify({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      }).length;

      const tokens = Math.ceil(schemaSize / 4);

      if (tool.shouldDefer && !this.discoveredTools.has(tool.name)) {
        deferred += tokens;
      } else {
        active += tokens;
      }
    }

    return { active, deferred, total: active + deferred };
  }

  // 提示
  getDeferredToolSummary(): string {
    const deferred = this.getAll().filter((tool) => {
      return tool.shouldDefer && !this.discoveredTools.has(tool.name);
    });

    if (deferred.length === 0) return "";

    const lines = deferred.map((t) => {
      const hint = t.searchHint ? ` — ${t.searchHint}` : "";
      return `  - ${t.name}${hint}`;
    });

    return `\n以下工具可用，但需要先通过 tool_search 搜索获取完整定义：\n${lines.join("\n")}`;
  }
}

/**
 * 截断结果 Head/Tail 60/40 分割
 * @param text
 * @param maxChars
 * @returns
 */
export function truncateResult(text: string, maxChars: number = DEFAULT_MAX_RESULT_CHARS): string {
  if (text.length <= maxChars) return text;

  const headSize = Math.floor(maxChars * 0.6);
  const tailSize = maxChars - headSize;
  const head = text.slice(0, headSize);
  const tail = text.slice(-tailSize);
  const dropped = text.length - headSize - tailSize;

  return `${head}\n\n... [省略 ${dropped} 字符] ...\n\n${tail}`;
}
