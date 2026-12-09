import type { ModelMessage } from 'ai';
import { textToolResultOutput, toolResultOutputToText } from './tool-result-output.js';

/**
 * 假设的上下文窗口大小
 * 参考 Claude 200K 模型的上下文窗口，单位 token
 */
export const CONTEXT_WINDOW = 200_000;

/**
 * 判断工具结果消息是否包含错误信息
 * 错误结果跨越所有层级受保护，永不截断/修剪/清理，保留完整失败现场供模型分析
 */
export function isErrorToolMessage(msg: ModelMessage): boolean {
  if (msg.role !== 'tool' || !Array.isArray(msg.content)) return false;
  const outputText = (msg.content as any[])
    .map((p: any) => (p && 'output' in p && p.output ? toolResultOutputToText(p.output) : ''))
    .join('');
  return /error|失败|不存在|denied|refused|timeout/i.test(outputText);
}

// ── Layer 1: Token 估算与追踪 ────────────────────────

/**
 * Token 追踪器
 * 结合 API 返回的精确 inputTokens 和本地字符估算，提供实时 token 水位
 */
export class TokenTracker {
  private lastPreciseCount = 0;
  private pendingChars = 0;

  constructor(private readonly contextWindow = CONTEXT_WINDOW) {}

  /**
   * 用 API 返回的精确 prompt/input tokens 校准计数器
   */
  updateFromAPI(promptTokens: number): void {
    this.lastPreciseCount = promptTokens;
    this.pendingChars = 0;
  }

  /**
   * 在两次 API 调用之间累加新增内容的字符数
   */
  addMessage(content: string): void {
    this.pendingChars += content.length;
  }

  /**
   * 压缩或防线清理后，用新的估算值重置基准
   */
  resetEstimate(estimatedTokens: number): void {
    this.lastPreciseCount = estimatedTokens;
    this.pendingChars = 0;
  }

  get estimatedTokens(): number {
    return this.lastPreciseCount + Math.ceil((this.pendingChars / 4) * 1.2);
  }

  get status(): { tokens: number; percent: number; needsAction: boolean } {
    const tokens = this.estimatedTokens;
    const percent = Math.round((tokens / this.contextWindow) * 100);
    return {
      tokens,
      percent,
      needsAction: percent >= 75,
    };
  }
}

/**
 * 估算消息列表的 token 数（含 1.2 倍中文安全系数）
 */
export function estimateMessageTokens(messages: ModelMessage[]): number {
  let chars = 0;
  for (const msg of messages) {
    if (typeof msg.content === 'string') {
      chars += msg.content.length;
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if ('text' in part && typeof part.text === 'string') {
          chars += part.text.length;
        } else if ('output' in part && part.output) {
          chars += toolResultOutputToText(part.output).length;
        }
      }
    }
  }
  return Math.ceil((chars / 4) * 1.2);
}

// ── Layer 2: 动态工具结果截断 ──────────────────

export interface TruncationConfig {
  maxSingleResult: number;
  contextBudgetChars: number;
}

export const DEFAULT_TRUNCATION: TruncationConfig = {
  maxSingleResult: Math.floor(CONTEXT_WINDOW * 0.5 * 2),
  contextBudgetChars: Math.floor(CONTEXT_WINDOW * 0.75 * 4),
};

/**
 * Pass 1: 单条超长工具结果按 Head 60% / Tail 40% 截断
 * Pass 2: 总字符超预算时，从最早的 tool 消息开始替换为占位符（跳过错误结果）
 */
export function truncateToolResults(
  messages: ModelMessage[],
  config: TruncationConfig = DEFAULT_TRUNCATION,
): { messages: ModelMessage[]; truncated: number; compacted: number } {
  let truncated = 0;
  let compacted = 0;

  // Pass 1: 单条超长结果截断
  const result = messages.map((msg) => {
    if (msg.role !== 'tool' || !Array.isArray(msg.content)) return msg;
    if (isErrorToolMessage(msg)) return msg;

    const newContent = msg.content.map((part: any) => {
      if (!part.output) return part;
      const text = toolResultOutputToText(part.output);
      if (text.length <= config.maxSingleResult) return part;

      truncated++;
      const maxChars = config.maxSingleResult;
      const headSize = Math.floor(maxChars * 0.6);
      const tailSize = Math.floor(maxChars * 0.4);
      const head = text.slice(0, headSize);
      const tail = text.slice(-tailSize);

      return {
        ...part,
        output: textToolResultOutput(`${head}\n\n[truncated: ${text.length} → ${maxChars} chars]\n\n${tail}`),
      };
    });

    return { ...msg, content: newContent };
  });

  // Pass 2: 计算总字符数
  let totalChars = result.reduce((sum, msg) => {
    if (typeof msg.content === 'string') return sum + msg.content.length;
    if (Array.isArray(msg.content)) {
      return (
        sum +
        (msg.content as any[]).reduce((s, p) => {
          if (p && 'output' in p && p.output) return s + toolResultOutputToText(p.output).length;
          if (p && 'text' in p && typeof p.text === 'string') return s + p.text.length;
          return s;
        }, 0)
      );
    }
    return sum;
  }, 0);

  if (totalChars > config.contextBudgetChars) {
    for (let i = 0; i < result.length && totalChars > config.contextBudgetChars; i++) {
      const msg = result[i];
      if (msg.role !== 'tool' || !Array.isArray(msg.content)) continue;
      if (isErrorToolMessage(msg)) continue;

      const toolName = (msg.content as any[])[0]?.toolName || 'unknown';
      const oldSize = (msg.content as any[]).reduce(
        (s: number, p: any) => s + (p && 'output' in p && p.output ? toolResultOutputToText(p.output).length : 0),
        0,
      );
      const placeholder = `[compacted: ${toolName} output removed to free context]`;
      if (oldSize <= placeholder.length) continue;

      result[i] = {
        ...msg,
        content: (msg.content as any[]).map((p: any) => ({
          ...p,
          output: textToolResultOutput(placeholder),
        })),
      };
      totalChars -= oldSize - placeholder.length;
      compacted++;
    }
  }

  return { messages: result, truncated, compacted };
}

// ── Layer 3: TTL 修剪 ─────────────────────────

export interface TTLConfig {
  softTTLMs: number;
  hardTTLMs: number;
  keepHeadTail: number;
}

export const DEFAULT_TTL: TTLConfig = {
  softTTLMs: 5 * 60 * 1000,
  hardTTLMs: 10 * 60 * 1000,
  keepHeadTail: 1500,
};

export interface PruneResult {
  messages: ModelMessage[];
  softPruned: number;
  hardPruned: number;
}

/**
 * 按消息年龄对工具结果进行分级修剪（错误结果受保护）
 */
export function ttlPrune(
  messages: ModelMessage[],
  timestamps: Map<number, number>,
  config: TTLConfig = DEFAULT_TTL,
): PruneResult {
  const now = Date.now();
  let softPruned = 0;
  let hardPruned = 0;

  const result = messages.map((msg, idx) => {
    if (msg.role !== 'tool' || !Array.isArray(msg.content)) return msg;

    const ts = timestamps.get(idx);
    if (!ts) return msg;

    if (isErrorToolMessage(msg)) return msg;

    const age = now - ts;

    // 硬清除
    if (age >= config.hardTTLMs) {
      const toolName = (msg.content[0] as any)?.toolName || 'unknown';
      const placeholder = `[tool result expired: ${toolName}]`;
      const currentText = (msg.content[0] as any)?.output
        ? toolResultOutputToText((msg.content[0] as any).output)
        : '';
      if (currentText === placeholder) return msg;

      hardPruned++;
      return {
        ...msg,
        content: msg.content.map((part: any) => ({
          ...part,
          output: textToolResultOutput(placeholder),
        })),
      };
    }

    // 软修剪
    if (age >= config.softTTLMs) {
      const newContent = msg.content.map((part: any) => {
        if (!part.output) return part;
        const text = toolResultOutputToText(part.output);
        if (text.length <= config.keepHeadTail * 2) return part;
        if (text.includes('[soft pruned:')) return part;

        softPruned++;
        const head = text.slice(0, config.keepHeadTail);
        const tail = text.slice(-config.keepHeadTail);
        const removed = text.length - config.keepHeadTail * 2;

        return {
          ...part,
          output: textToolResultOutput(
            `${head}\n\n[soft pruned: ${removed} chars removed, content older than ${Math.round(config.softTTLMs / 60000)}min]\n\n${tail}`,
          ),
        };
      });
      return { ...msg, content: newContent };
    }

    return msg;
  });

  return { messages: result, softPruned, hardPruned };
}

// ── 三层防线组合 ───────────────────────────────

export interface DefenseConfig {
  truncation?: TruncationConfig;
  ttl?: TTLConfig;
}

export interface DefenseResult {
  messages: ModelMessage[];
  tokenEstimate: number;
  truncated: number;
  compacted: number;
  softPruned: number;
  hardPruned: number;
}

/**
 * 执行完整的三层即时防线：Layer 2 (空间截断) → Layer 3 (时间 TTL) → Layer 1 (Token 估算)
 */
export function applyDefense(
  messages: ModelMessage[],
  timestamps: Map<number, number>,
  config?: DefenseConfig,
): DefenseResult {
  const trunc = truncateToolResults(messages, config?.truncation);
  let result = trunc.messages;

  const prune = ttlPrune(result, timestamps, config?.ttl);
  result = prune.messages;

  const tokenEstimate = estimateMessageTokens(result);

  return {
    messages: result,
    tokenEstimate,
    truncated: trunc.truncated,
    compacted: trunc.compacted,
    softPruned: prune.softPruned,
    hardPruned: prune.hardPruned,
  };
}
