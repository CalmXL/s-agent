import { existsSync, readFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { extname, join, resolve } from "node:path";
import type { ToolDefinition } from "./registry.js";

const IS_WINDOWS = process.platform === "win32";
const utf8Strict = new TextDecoder("utf-8", { fatal: true });
const utf8Loose = new TextDecoder("utf-8");
const gbkDecoder = IS_WINDOWS ? new TextDecoder("gb18030") : null;

function decodeShellOutput(data: Buffer | string | null | undefined): string {
  if (!data) return "";
  if (typeof data === "string") return data;
  try {
    return utf8Strict.decode(data);
  } catch {
    return (gbkDecoder ?? utf8Loose).decode(data);
  }
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".tsx": "application/javascript; charset=utf-8", // 让浏览器把 .tsx 当 JS 加载
  ".ts": "application/javascript; charset=utf-8",
};

export function createShellTools(
  workspaceDir: string = process.cwd(),
): ToolDefinition[] {
  let previewServer: Server | null = null;

  const bashTool: ToolDefinition = {
    name: "bash",
    description: IS_WINDOWS
      ? "执行 shell 命令并返回输出（当前为 Windows，默认使用 cmd.exe，非 bash）。优先使用内置文件/搜索工具；避免假定 ls/cat/grep/rm -rf 等 POSIX 命令；避免交互式命令（如裸 date，请用 date /t）；调用 PowerShell 的 Invoke-WebRequest 时务必加 -UseBasicParsing 或改用 curl.exe"
      : "执行 shell 命令并返回输出。适合运行脚本、检查环境、执行构建等操作",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "要执行的 shell 命令" },
      },
      required: ["command"],
      additionalProperties: false,
    },
    isConcurrencySafe: false,
    isReadOnly: false,
    maxResultChars: 3000,
    execute: async ({ command }: { command: string }) => {
      try {
        execSync("echo test", {
          cwd: workspaceDir,
          stdio: "ignore",
          windowsHide: true,
        });
      } catch {
        return `[bash 不可用] 当前 Sandbox 不支持 shell 命令。本地终端运行 super-agent 可使用 bash 工具。`;
      }

      try {
        const output = execSync(command, {
          cwd: workspaceDir,
          timeout: 10000,
          maxBuffer: 1024 * 1024,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
        return decodeShellOutput(output) || "(命令执行成功，无输出)";
      } catch (err: any) {
        const stderr = decodeShellOutput(err.stderr);
        const stdout = decodeShellOutput(err.stdout);
        return `命令执行失败 (exit ${err.status ?? 1}):\n${stderr || stdout || err.message}`;
      }
    },
  };

  const startPreviewTool: ToolDefinition = {
    name: "start_preview",
    description: "启动 app/ 目录的预览服务器。生成应用文件后必须立即调用此工具",
    parameters: {
      type: "object",
      properties: { port: { type: "number" } },
      required: [],
      additionalProperties: false,
    },
    isConcurrencySafe: false,
    isReadOnly: false,
    shouldDefer: true,
    execute: async ({ port = 8080 }: { port?: number } = {}) => {
      if (previewServer) return `预览服务器已在运行 → http://localhost:${port}`;
      const root = resolve(workspaceDir, "app");
      if (!existsSync(root)) return `错误：${root} 目录不存在`;

      previewServer = createServer((req, res) => {
        const urlPath = (req.url?.split("?")[0] || "/").replace(
          /\/$/,
          "/index.html",
        );
        const filePath = join(root, urlPath === "/" ? "/index.html" : urlPath);
        try {
          if (!filePath.startsWith(root)) {
            res.writeHead(403);
            res.end();
            return;
          }
          res.writeHead(200, {
            "Content-Type":
              MIME[extname(filePath).toLowerCase()] || "application/octet-stream",
            "Cache-Control": "no-cache",
          });
          res.end(readFileSync(filePath));
        } catch {
          res.writeHead(404);
          res.end("Not Found");
        }
      });

      return new Promise<string>((resolvePromise) => {
        previewServer!.listen(port, () => {
          resolvePromise(`✓ 预览服务器已启动 → http://localhost:${port}`);
        });
      });
    },
  };

  return [bashTool, startPreviewTool];
}

const defaultShellTools = createShellTools();
export const [bashTool, startPreviewTool] = defaultShellTools;
