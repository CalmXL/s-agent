import type { ModelMessage } from "ai";
import type { BudgetState } from "../agent/agent-loop.js";
import type { TokenTracker } from "../context/defense.js";
import type { ToolRegistry } from "../tools/tool-registry.js";
import type {
  PromptBuilder,
  PromptContext,
} from "../context/prompt-builder.js";
import type { UsageTracker } from "../usage/tracker.js";
import type { SessionStore } from "../session/store.js";
import type { MemoryStore } from "../memory/store.js";
import { SqliteVectorStore } from "../rag/sqlite-store.js";

export interface CommandContext {
  messages: ModelMessage[];
  timestamps: Map<number, number>;
  registry: ToolRegistry;
  builder: PromptBuilder;
  budget: BudgetState;
  tracker: UsageTracker;
  tokenTracker?: TokenTracker;
  sessionStore: SessionStore;
  model: any;
  makePromptCtx: () => PromptContext;
  ask: () => void;
  memoryStore?: MemoryStore;
  [key: string]: any;
  vectorStore: SqliteVectorStore;
}

export type CommandHandler = (
  cmd: string,
  ctx: CommandContext,
) => boolean | "async";

export function createDispatcher(handlers: CommandHandler[]): CommandHandler {
  return (cmd, ctx) => {
    for (const h of handlers) {
      const result = h(cmd, ctx);
      if (result) return result;
    }
    return false;
  };
}
