import type { ToolDefinition, ToolRegistry } from "./tool-registry.js";

/**
 * 创建 tool_search 元工具，用于在运行时按名称检索延迟工具的完整定义。
 */
export function createToolSearchTool(registry: ToolRegistry): ToolDefinition {
  return {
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
}
