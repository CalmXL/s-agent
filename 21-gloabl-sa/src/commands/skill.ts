import { type ModelMessage } from "ai";
import { agentLoop } from "../agent/loop.js";
import type { CommandHandler } from "./index.js";
import type { SkillDefinition, SkillLoader } from "../skills/loader.js";

function formatSkillBlock(skill: SkillDefinition): string {
  return `[Skill: ${skill.name}]\n目录: ${skill.dirPath}\n\n${skill.content}`;
}

/**
 * 创建与 Skill 相关的命令行处理列表
 * @param skillLoader 负责读取和解析本地技能加载器的实现
 * @param activeSkills 当前上下文中已经被激活的技能名称合集
 * @returns 返回一组 CommandHandler 数组，按顺序匹配用户输入的命令
 */
export function createSkillCommands(
  skillLoader: SkillLoader,
  activeSkills: Set<string>,
): CommandHandler[] {
  return [
    // ---------------------------------------------------------
    // 命令：/skill、 /skill list 、skill list
    // 功能：列出所有可用的技能
    // ---------------------------------------------------------
    (cmd, ctx) => {
      if (cmd !== "/skill" && cmd !== "/skill list" && cmd !== "skill list")
        return false;
      const skills = skillLoader.list();
      if (skills.length === 0) {
        console.log(
          "\n[skills] 没有找到任何 skill。可在全局 ~/.super-agent/skills/ 或项目 .skills/ 下创建 <name>/SKILL.md。\n",
        );
        return true;
      }
      console.log(`\n[skills] 共 ${skills.length} 个可用：`);
      for (const s of skills) {
        const active = activeSkills.has(s.name) ? " ✓ 已激活" : "";
        const sourceTag = s.source ? ` [${s.source}]` : "";
        console.log(`  /${s.name}${sourceTag} — ${s.description}${active}`);
        if (s.whenToUse) console.log(`    适用场景: ${s.whenToUse}`);
      }
      console.log("");
      return true;
    },

    // ---------------------------------------------------------
    // 命令：/skill load <name>
    // 功能：激活指定的技能（通过消息流注入正文，保持 system prompt 稳定）
    // ---------------------------------------------------------
    (cmd, ctx) => {
      const match = cmd.match(/^\/skill\s+load\s+(\S+)$/);
      if (!match) return false;
      const name = match[1];
      const skill = skillLoader.get(name);
      if (!skill) {
        console.log(`\n[skills] 找不到 skill: ${name}\n`);
        return true;
      }
      if (activeSkills.has(name)) {
        console.log(`\n[skills] ${name} 已处于激活状态\n`);
        return true;
      }
      activeSkills.add(name);
      const content = `[已激活 Skill]\n${formatSkillBlock(skill)}`;
      const msg: ModelMessage = { role: "user", content };
      ctx.messages.push(msg);
      ctx.timestamps.set(ctx.messages.length - 1, Date.now());
      ctx.tokenTracker?.addMessage(content);
      ctx.sessionStore.append(msg);
      console.log(`\n[skills] 已激活: ${name} — ${skill.description}\n`);
      return true;
    },

    // ---------------------------------------------------------
    // 命令：/skill unload <name>
    // 功能：从活跃列表移除指定的技能
    // ---------------------------------------------------------
    (cmd) => {
      const match = cmd.match(/^\/skill\s+unload\s+(\S+)$/);
      if (!match) return false;
      const name = match[1];
      if (!activeSkills.has(name)) {
        console.log(`\n[skills] ${name} 未激活\n`);
        return true;
      }
      activeSkills.delete(name);
      console.log(
        `\n[skills] 已卸载: ${name}（已从活跃列表移除；历史消息中已注入的内容不受影响，如需彻底清除请开启新会话）\n`,
      );
      return true;
    },

    // ---------------------------------------------------------
    // 命令：/skill reload、skill reload
    // 功能：重新扫描并加载本地 .skills 目录
    // ---------------------------------------------------------
    (cmd) => {
      if (cmd !== "/skill reload" && cmd !== "skill reload") return false;
      const skills = skillLoader.load();
      const validNames = new Set(skills.map((s) => s.name));
      for (const name of activeSkills) {
        if (!validNames.has(name)) activeSkills.delete(name);
      }
      console.log(`\n[skills] 已重新加载，共 ${skills.length} 个可用。\n`);
      return true;
    },

    // ---------------------------------------------------------
    // 命令：/<skill-name> [args]
    // 功能: 动态指令匹配。直接使用斜杠+技能名 如 /code-review 贴入代码
    //      保留多行参数格式，正文仅在 user 消息中注入一次，不改 system prompt
    // ---------------------------------------------------------
    (cmd, ctx) => {
      if (!cmd.startsWith("/")) return false;
      const match = cmd.slice(1).match(/^(\S+)([\s\S]*)$/);
      if (!match) return false;
      const name = match[1];
      const args = match[2].trim();

      // 尝试获取同名技能。如果不存在，返回 false。
      const skill = skillLoader.get(name);
      if (!skill) return false;

      const alreadyActive = activeSkills.has(name);
      activeSkills.add(name);
      console.log(
        `\n[skills] ${alreadyActive ? "复用已激活" : "激活"} ${name}，开始执行...`,
      );

      const content = alreadyActive
        ? args || `请按已加载的 ${skill.name} skill 的流程继续执行。`
        : args
          ? `${formatSkillBlock(skill)}\n\n用户指令:\n${args}`
          : `${formatSkillBlock(skill)}\n\n请按上述 ${skill.name} skill 的流程开始执行。`;

      // 构建要发送给大模型的新消息，并推入当前对话上下文
      const userMsg: ModelMessage = { role: "user", content };
      ctx.messages.push(userMsg);
      ctx.timestamps.set(ctx.messages.length - 1, Date.now());
      ctx.tokenTracker?.addMessage(content);
      ctx.sessionStore.append(userMsg);

      // 构建当前系统 Prompt 状态（仅含静态 skill 索引），并记录当前消息列表长度
      const currentSystem = ctx.builder.build(ctx.makePromptCtx());
      const beforeLen = ctx.messages.length;

      agentLoop(
        ctx.model,
        ctx.registry,
        ctx.messages,
        currentSystem,
        ctx.budget,
        {
          timestamps: ctx.timestamps,
          tracker: ctx.tokenTracker,
          usageTracker: ctx.tracker,
        },
      )
        .then(async () => {
          const newMessages = ctx.messages.slice(beforeLen);
          const now = Date.now();
          for (let i = beforeLen; i < ctx.messages.length; i++)
            ctx.timestamps.set(i, now);
          ctx.sessionStore.appendAll(newMessages);
          await ctx.runPostTurn?.();
          ctx.ask();
        })
        .catch((err) => {
          console.error(`\n[skills] 执行 ${name} 失败:`, err);
          ctx.ask();
        });

      return "async";
    },
  ];
}
