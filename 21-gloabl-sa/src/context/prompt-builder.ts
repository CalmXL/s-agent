import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * Prompt 上下文接口，包含构建 prompt 所需的运行时信息
 */
export interface PromptContext {
  toolCount: number;
  deferredToolSummary: string;
  sessionMessageCount: number;
  sessionId: string;
}

type PipeFn = (ctx: PromptContext) => string | null;

export class PromptBuilder {
  private pipes: Array<{ name: string; fn: PipeFn }> = [];

  pipe(name: string, fn: PipeFn): this {
    this.pipes.push({ name, fn });
    return this;
  }

  build(ctx: PromptContext): string {
    const sections: string[] = [];

    for (const { fn } of this.pipes) {
      const result = fn(ctx);
      if (result !== null) {
        sections.push(result);
      }
    }

    return sections.join("\n\n");
  }

  debug(ctx: PromptContext): void {
    console.log("\n=== Prompt Pipe Debug ===");
    for (const { name, fn } of this.pipes) {
      const result = fn(ctx);
      const status = result !== null ? `[ON] ${result.length} chars` : "[OFF]";
      console.log(`  ${name}: ${status}`);
    }
    console.log("========================\n");
  }
}

export function coreRules(): PipeFn {
  const osInfo =
    process.platform === "win32"
      ? `Windows (${process.arch})，bash 工具实际运行在 cmd.exe 下`
      : process.platform === "darwin"
        ? `macOS (${process.arch})`
        : `${process.platform} (${process.arch})`;
  return () => `你是 Super Agent，一个有工具调用能力的 AI 助手。
当前运行环境：${osInfo}。
你的行为准则：
- 先读文件再修改，不要凭记忆编辑
- 不要加没被要求的功能
- 工具调用失败时，换一个思路而不是重复同样的操作
- 回答要简洁直接`;
}

function detectGitBranch(workspaceDir: string): string | null {
  try {
    const branch = execSync("git rev-parse --abbrev-ref HEAD", {
      cwd: workspaceDir,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    })
      .toString("utf-8")
      .trim();
    return branch || null;
  } catch {
    return null;
  }
}

const PROJECT_INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md"];
const MAX_INSTRUCTION_CHARS = 8000;

export function workspaceContext(workspaceDir: string): PipeFn {
  const gitBranch = detectGitBranch(workspaceDir);

  let instructionSection = "";
  for (const filename of PROJECT_INSTRUCTION_FILES) {
    const fullPath = path.join(workspaceDir, filename);
    if (!fs.existsSync(fullPath)) continue;
    try {
      const raw = fs.readFileSync(fullPath, "utf-8").trim();
      if (!raw) continue;
      const body =
        raw.length > MAX_INSTRUCTION_CHARS
          ? raw.slice(0, MAX_INSTRUCTION_CHARS) + "\n...(已截断)"
          : raw;
      instructionSection = `\n\n[项目指令 ${filename}]\n${body}`;
      break;
    } catch {
      /* ignore unreadable instruction file */
    }
  }

  return () => {
    const lines = [
      `[工作区信息]`,
      `- 当前项目目录: ${workspaceDir}`,
      ...(gitBranch ? [`- Git 分支: ${gitBranch}`] : []),
      `- 所有相对路径的文件读写、搜索和 shell 命令都默认在当前项目目录下执行。`,
    ];
    return lines.join("\n") + instructionSection;
  };
}

export function toolGuide(): PipeFn {
  return (ctx) => {
    if (ctx.toolCount === 0) return null;
    return `你有 ${ctx.toolCount} 个工具可用。需要操作本地文件时使用内置工具，需要访问外部服务时使用 MCP 工具。涉及多个独立目标的调研、对比任务的时候，优先使用 spawn_agent 并行执行任务`;
  };
}

export function deferredTools(): PipeFn {
  return (ctx) => {
    if (!ctx.deferredToolSummary) return null;
    return `如果你需要的工具不在当前列表中，使用 tool_search 工具搜索。${ctx.deferredToolSummary}`;
  };
}

export function sessionContext(): PipeFn {
  return (ctx) => {
    if (ctx.sessionMessageCount === 0) return null;
    return `[会话信息] 当前会话 ${ctx.sessionId}，已有 ${ctx.sessionMessageCount} 条历史消息。`;
  };
}
