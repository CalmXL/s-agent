import { type ModelMessage } from "ai";
import { agentLoop } from "../agent/loop.js";
import type { CommandHandler } from "./index.js";

const DREAM_PROMPT = [
  "请对记忆库做一次健康扫描并生成整理方案（dream），严格按以下规则执行：",
  "",
  "**重要约束：本轮只做扫描和分析，严禁调用 `memory save` 或 `memory delete` 对记忆文件做任何修改！必须等用户明确确认后，才能在后续对话中执行实际修改。**",
  "",
  "**阶段 1：扫描** — 调用 `memory lint` 扫描全库（lint 结果已包含 filename、问题清单和内容预览，不需要逐条 read）。如果记忆库健康没有问题，直接告知用户即可。",
  "**阶段 2：输出整理清单** — 根据 lint 报告，按编号整理出建议操作清单，每条必须写明：",
  "  - 编号（如 1、2、3）与操作类型：`[删除]` / `[合并]` / `[更新]` / `[保留观察]`",
  "  - 目标 `filename`（如 `project_old-build-config.md`）",
  "  - 建议理由（基于 lint 发现的具体问题）",
  "  - 若为 `[合并]` 或 `[更新]`，简述拟修改后的内容摘要；若为 `[合并]`，写明保留哪个 filename、删除哪个 filename",
  "**阶段 3：等待用户确认** — 清单末尾请明确询问用户：回复“全部执行”、指定编号（如“只执行 1、3”）或“取消”；在收到用户确认前不做任何写入或删除。",
  "",
  "注意：后续用户确认执行时，`memory` 的 `read` 和 `delete` 都需要传 `filename` 参数（不是 `name`），直接使用清单中的 `filename` 即可。",
].join("\n");

export const dreamCommands: CommandHandler[] = [
  (cmd, ctx) => {
    if (cmd !== "/dream" && cmd !== "dream") return false;
    console.log("\n[dream] 开始扫描记忆库并生成整理清单...");

    const userMsg: ModelMessage = { role: "user", content: DREAM_PROMPT };
    ctx.messages.push(userMsg);
    ctx.timestamps.set(ctx.messages.length - 1, Date.now());
    ctx.tokenTracker?.addMessage(DREAM_PROMPT);
    ctx.sessionStore.append(userMsg);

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
      .then(() => {
        const newMessages = ctx.messages.slice(beforeLen);
        const now = Date.now();
        for (let i = beforeLen; i < ctx.messages.length; i++)
          ctx.timestamps.set(i, now);
        ctx.sessionStore.appendAll(newMessages);
        console.log(`  [dream 清单已生成，等待你确认是否执行]\n`);
        ctx.ask();
      })
      .catch((err) => {
        console.error(`  [dream 失败]`, err);
        ctx.ask();
      });

    return "async";
  },
];
