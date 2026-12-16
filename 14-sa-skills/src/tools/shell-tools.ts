import { existsSync, readFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { extname, join, resolve } from "node:path";
import type { ToolDefinition } from "./tool-registry.js";

export const bashTool: ToolDefinition = {
  name: "bash",
  description:
    "执行 shell 命令并返回输出。适合运行脚本、检查环境、执行构建等操作",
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
      execSync("echo test", { stdio: "ignore" });
    } catch {
      return `[bash 不可用] 当前 Sandbox 不支持 shell 命令。本地终端运行 pnpm start 可使用 bash 工具。`;
    }

    try {
      const output = execSync(command, {
        encoding: "utf-8",
        timeout: 10000,
        maxBuffer: 1024 * 1024,
        stdio: ["pipe", "pipe", "pipe"],
      });
      return output || "(命令执行成功，无输出)";
    } catch (err: any) {
      const stderr = err.stderr || "";
      const stdout = err.stdout || "";
      return `命令执行失败 (exit ${err.status || 1}):\n${stderr || stdout || err.message}`;
    }
  },
};

let previewServer: Server | null = null;

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".tsx": "application/javascript; charset=utf-8", // 让浏览器把 .tsx 当 JS 加载
  ".ts": "application/javascript; charset=utf-8",
  // ...
};

export const startPreviewTool: ToolDefinition = {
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
    const root = resolve("app");
    if (!existsSync(root)) return "错误：app/ 目录不存在";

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

    return new Promise<string>((resolve) => {
      previewServer!.listen(port, () => {
        resolve(`✓ 预览服务器已启动 → http://localhost:${port}`);
      });
    });
  },
};
