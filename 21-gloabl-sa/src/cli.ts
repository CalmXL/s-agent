import type { SuperAgentConfig } from "./config/schema.js";

export type CliCommand = "chat" | "init" | "paths" | "help" | "version";

export interface CliOptions {
  command: CliCommand;
  cwd?: string;
  configPath?: string;
  continueSession: boolean;
  localInit: boolean;
  sessionId?: string;
  modelName?: string;
  role?: SuperAgentConfig["security"]["defaultRole"];
}

const VALID_ROLES = new Set(["owner", "collaborator", "guest"]);

export function parseCliArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    command: "chat",
    continueSession: false,
    localInit: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    if (arg === "init" || arg === "--init") {
      opts.command = "init";
      continue;
    }
    if (arg === "paths" || arg === "doctor") {
      opts.command = "paths";
      continue;
    }
    if (arg === "-h" || arg === "--help" || arg === "help") {
      opts.command = "help";
      continue;
    }
    if (arg === "-v" || arg === "--version") {
      opts.command = "version";
      continue;
    }
    if (arg === "-c" || arg === "--continue") {
      opts.continueSession = true;
      continue;
    }
    if (arg === "--local") {
      opts.localInit = true;
      continue;
    }
    if (arg === "--global") {
      opts.localInit = false;
      continue;
    }

    if (arg === "-C" || arg === "--cwd") {
      opts.cwd = argv[++i];
      continue;
    }
    if (arg.startsWith("--cwd=")) {
      opts.cwd = arg.slice("--cwd=".length);
      continue;
    }

    if (arg === "--config") {
      opts.configPath = argv[++i];
      continue;
    }
    if (arg.startsWith("--config=")) {
      opts.configPath = arg.slice("--config=".length);
      continue;
    }

    if (arg === "-s" || arg === "--session") {
      opts.sessionId = argv[++i];
      continue;
    }
    if (arg.startsWith("--session=")) {
      opts.sessionId = arg.slice("--session=".length);
      continue;
    }

    if (arg === "-m" || arg === "--model") {
      opts.modelName = argv[++i];
      continue;
    }
    if (arg.startsWith("--model=")) {
      opts.modelName = arg.slice("--model=".length);
      continue;
    }

    if (arg === "--role") {
      const role = argv[++i];
      if (role && VALID_ROLES.has(role)) {
        opts.role = role as CliOptions["role"];
      }
      continue;
    }
    if (arg.startsWith("--role=")) {
      const role = arg.slice("--role=".length);
      if (VALID_ROLES.has(role)) {
        opts.role = role as CliOptions["role"];
      }
      continue;
    }
  }

  return opts;
}

export function printCliHelp(): void {
  console.log(`
Super Agent CLI — 可在任意项目目录下启动的本地 AI 编程助手

用法:
  super-agent [选项]                在当前目录启动交互会话（也可使用简写 sa）
  super-agent init [--local]        初始化配置（默认写入 ~/.super-agent/；--local 写入当前项目）
  super-agent paths                 查看全局目录、工作区、配置与状态路径解析结果

选项:
  -C, --cwd <dir>                   指定目标项目工作目录（默认当前目录）
  -c, --continue                    恢复上一次会话历史
  -s, --session <id>                指定会话 ID（覆盖配置）
  -m, --model <name>                指定模型名称（覆盖配置）
      --role <role>                 指定安全角色: owner | collaborator | guest
      --config <path>               指定额外配置文件路径（最高文件优先级）
  -v, --version                     显示版本号
  -h, --help                        显示帮助信息

环境变量:
  SUPER_AGENT_HOME                  自定义全局配置与状态根目录（默认 ~/.super-agent）
`);
}
