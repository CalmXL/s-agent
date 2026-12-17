import path from "node:path";
import type { MemoryStore } from "../memory/store.js";
import type { ToolDefinition } from "./tool-registry.js";

export function createMemoryTool(memoryStore: MemoryStore): ToolDefinition {
  return {
    name: "memory",
    description:
      "管理跨会话记忆。action: save（保存）| list（列表）| search（BM25搜索）| read（读取）| delete（删除）| lint（健康度扫描）",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["save", "list", "search", "read", "delete", "lint"],
        },
        name: { type: "string", description: "记忆名称（save 时必填）" },
        description: {
          type: "string",
          description: "一句话描述（save 时必填）",
        },
        type: {
          type: "string",
          enum: ["user", "feedback", "project", "reference"],
          description: "记忆类型（save 时必填）",
        },
        content: { type: "string", description: "记忆内容（save 时必填）" },
        query: { type: "string", description: "搜索关键词（search 时必填）" },
        filename: {
          type: "string",
          description: "文件名（read/delete 时必填）",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
    isConcurrencySafe: false,
    isReadOnly: false,
    execute: async (args: any) => {
      switch (args.action) {
        case "save": {
          if (!args.name || !args.type || !args.content) {
            return "保存失败：需要 name、type、content 参数";
          }
          const filename = memoryStore.save({
            name: args.name,
            description: args.description || args.name,
            type: args.type,
            content: args.content,
          });
          return `已保存到记忆: ${filename}`;
        }
        case "list": {
          const entries = memoryStore.list();
          if (entries.length === 0) return "当前没有存储任何记忆。";
          return (
            `记忆列表（共 ${entries.length} 条记忆）：\n` +
            entries
              .map(
                (e) =>
                  `  [${e.type}] ${e.name} (${path.basename(e.filePath)}) — ${e.description}`,
              )
              .join("\n")
          );
        }
        case "search": {
          const results = memoryStore.search(args.query || "");
          if (results.length === 0)
            return `没有找到与 "${args.query}" 相关的记忆。`;
          return (
            `搜索结果（${results.length} 条匹配）：\n` +
            results
              .map(
                (e) =>
                  `  [${e.type}] ${e.name} (${path.basename(e.filePath)}) — ${e.description}`,
              )
              .join("\n")
          );
        }
        case "read": {
          if (!args.filename) return "读取失败：需要 filename 参数";
          return (
            memoryStore.loadFile(args.filename) ??
            `文件不存在: ${args.filename}`
          );
        }
        case "delete": {
          if (!args.filename) return "删除失败：需要 filename 参数";
          return memoryStore.delete(args.filename)
            ? `已删除: ${args.filename}`
            : `文件不存在: ${args.filename}`;
        }
        case "lint": {
          const reports = memoryStore.lint();
          if (reports.length === 0) {
            return "记忆库健康，没有发现问题。";
          }
          return (
            `发现 ${reports.length} 条存在问题的记忆：\n\n` +
            reports
              .map((r) => {
                const filename = path.basename(r.entry.filePath);
                const issues = r.issues
                  .map((i) => `  - [${i.kind}] ${i.message}`)
                  .join("\n");
                const preview =
                  r.entry.content.length > 300
                    ? r.entry.content.slice(0, 300) + "..."
                    : r.entry.content;
                return [
                  `filename: ${filename}`,
                  `type: ${r.entry.type} | name: ${r.entry.name} | description: ${r.entry.description}`,
                  `问题：\n${issues}`,
                  `内容预览：\n${preview}`,
                ].join("\n");
              })
              .join("\n\n---\n\n")
          );
        }
        default:
          return `未知操作: ${args.action}`;
      }
    },
  };
}
