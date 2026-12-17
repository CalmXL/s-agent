import type { SkillLoader } from "../skills/loader.js";
import type { ToolDefinition } from "./tool-registry.js";

/**
 * 创建通用 load_skill 工具，供模型按需加载 Skill 正文。
 * 正文通过 tool_result 进入消息流，避免修改 system prompt 破坏 prompt cache 前缀。
 */
export function createSkillTool(
  skillLoader: SkillLoader,
  activeSkills: Set<string>,
): ToolDefinition {
  return {
    name: "load_skill",
    description:
      "按名称加载指定 Skill 的完整操作指南。当用户的请求匹配系统提示中某个 Skill 的适用场景时调用。",
    parameters: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "要加载的 Skill 名称（如 code-review）",
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
    isConcurrencySafe: true,
    isReadOnly: true,
    maxResultChars: 20000,
    execute: async (args: { name?: string }) => {
      const name = (args?.name ?? "").trim();
      const available = skillLoader.list().map((s) => s.name);

      if (!name) {
        return `加载失败：缺少 name 参数。可用 skills: ${available.join(", ") || "无"}`;
      }

      const skill = skillLoader.get(name);
      if (!skill) {
        return `找不到 skill: ${name}。可用 skills: ${available.join(", ") || "无"}`;
      }

      activeSkills.add(skill.name);
      return `[Skill: ${skill.name}]\n目录: ${skill.dirPath}\n\n${skill.content}`;
    },
  };
}
