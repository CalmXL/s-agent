import {
  buildContextSnapshot,
  renderContextView,
  renderUsageView,
} from '../context/view.js';
import type {CommandHandler} from './index.js';

export const contextCommands: CommandHandler[] = [
  (cmd, ctx) => {
    if (cmd !== '/context' && cmd !== 'context') return false;
    const SYSTEM = ctx.builder.build(ctx.makePromptCtx());
    const memoryChars = ctx.memoryStore?.buildPromptSection()?.length ?? 0;
    const skillIndexChars = ctx.skillLoader?.buildPromptSection()?.length ?? 0;
    let activeSkillsChars = 0;
    if (ctx.skillLoader && ctx.activeSkills) {
      for (const name of ctx.activeSkills) {
        activeSkillsChars += ctx.skillLoader.get(name)?.content.length ?? 0;
      }
    }
    const skillsChars = skillIndexChars + activeSkillsChars;
    const snapshot = buildContextSnapshot({
      modelName: process.env.DASHSCOPE_API_KEY
        ? 'Qwen Plus'
        : 'Mock Model (开发用)',
      modelId: process.env.DASHSCOPE_API_KEY ? 'qwen3-6-plus' : 'mock-model',
      windowTokens: 1_000_000,
      systemPromptChars: Math.max(0, SYSTEM.length - memoryChars - skillIndexChars),
      toolDescriptionChars: ctx.registry
        .getActiveTools()
        .reduce(
          (a, t) =>
            a +
            t.name.length +
            (t.description?.length || 0) +
            JSON.stringify(t.parameters || {}).length,
          0,
        ),
      memoryChars,
      skillsChars,
      messages: ctx.messages,
    });
    console.log(renderContextView(snapshot));
    return true;
  },

  (cmd, ctx) => {
    if (cmd !== '/usage' && cmd !== 'usage') return false;
    console.log(renderUsageView(ctx.tracker));
    return true;
  },
];
