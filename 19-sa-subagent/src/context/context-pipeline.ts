import type { ModelMessage } from 'ai';
import {
  DEFAULT_COMPACTION_CONFIG,
  microcompact,
  summarize,
  type CompactionConfig,
} from './compressor.js';
import {
  applyDefense,
  estimateMessageTokens,
  TokenTracker,
  type DefenseConfig,
  type DefenseResult,
} from './defense.js';

export interface ContextState {
  summary: string;
  timestamps: Map<number, number>;
  tracker: TokenTracker;
}

export interface PipelineConfig {
  defense?: DefenseConfig;
  compaction?: Partial<CompactionConfig>;
}

export interface PostTurnPipelineResult {
  messages: ModelMessage[];
  summary: string;
  beforeTokens: number;
  afterDefenseTokens: number;
  afterMicrocompactTokens: number;
  finalTokens: number;
  defense: DefenseResult;
  microcompacted: number;
  summarizedCount: number;
}

/**
 * 在 summarize 折叠前 `compressedCount` 条消息后，重建 timestamps 索引映射，
 * 避免保留消息的数组下标偏移导致后续 TTL 失效。
 */
export function rebaseTimestampsAfterCompaction(
  timestamps: Map<number, number>,
  compressedCount: number,
  totalBefore: number,
): void {
  if (compressedCount <= 0) return;

  const next = new Map<number, number>();
  // index 0 是新生成的 summaryMessage，记录当前时间
  next.set(0, Date.now());

  for (let oldIdx = compressedCount; oldIdx < totalBefore; oldIdx++) {
    const ts = timestamps.get(oldIdx);
    if (ts !== undefined) {
      next.set(oldIdx - compressedCount + 1, ts);
    }
  }

  timestamps.clear();
  for (const [k, v] of next) {
    timestamps.set(k, v);
  }
}

/**
 * 步前轻量防线（0 LLM 成本）：
 * 在每次调用 streamText 前执行，防止单条超大工具输出或过期工具输出撑爆上下文窗口。
 */
export function prepareContextForModel(
  messages: ModelMessage[],
  timestamps: Map<number, number>,
  config?: DefenseConfig,
): DefenseResult {
  return applyDefense(messages, timestamps, config);
}

/**
 * 回合后四级漏斗管线：
 *   1. 三层即时防线（空间截断 + TTL 修剪 + Token 估算）
 *   2. 数量窗口清理（Microcompact：清理高频重复的旧工具结果）
 *   3. 二次水位检查（若仍超限或 TokenTracker 触发告警，则升级）
 *   4. LLM 结构化摘要（Summarize：折叠早期对话并同步重建 timestamps）
 */
export async function handlePostTurnContext(
  model: any,
  messages: ModelMessage[],
  state: ContextState,
  config?: PipelineConfig,
): Promise<PostTurnPipelineResult> {
  const compactionConfig: CompactionConfig = {
    ...DEFAULT_COMPACTION_CONFIG,
    ...config?.compaction,
  };

  const beforeTokens = estimateMessageTokens(messages);

  // Stage 1: 三层即时防线（截断 + TTL）
  const defense = applyDefense(messages, state.timestamps, config?.defense);
  let current = defense.messages;
  const afterDefenseTokens = defense.tokenEstimate;

  let microcompacted = 0;
  let afterMicrocompactTokens = afterDefenseTokens;
  let summarizedCount = 0;
  let nextSummary = state.summary;

  const needsCompaction =
    afterDefenseTokens >= compactionConfig.triggerTokens || state.tracker.status.needsAction;

  if (needsCompaction) {
    // Stage 2: Microcompact（清理最近 N 条之外的白名单非错误工具结果）
    const mc = microcompact(current, compactionConfig.keepRecentToolResults);
    current = mc.messages;
    microcompacted = mc.cleared;
    afterMicrocompactTokens = estimateMessageTokens(current);

    // Stage 3 & 4: 二次阈值判断，仍超限才升级到 LLM 摘要
    if (afterMicrocompactTokens >= compactionConfig.triggerTokens) {
      const totalBefore = current.length;
      const comp = await summarize(model, current, nextSummary, compactionConfig);
      if (comp.compressedCount > 0) {
        current = comp.messages;
        nextSummary = comp.summary;
        summarizedCount = comp.compressedCount;
        rebaseTimestampsAfterCompaction(state.timestamps, comp.compressedCount, totalBefore);
      }
    }
  }

  const finalTokens = estimateMessageTokens(current);
  state.summary = nextSummary;
  state.tracker.resetEstimate(finalTokens);

  return {
    messages: current,
    summary: nextSummary,
    beforeTokens,
    afterDefenseTokens,
    afterMicrocompactTokens,
    finalTokens,
    defense,
    microcompacted,
    summarizedCount,
  };
}
