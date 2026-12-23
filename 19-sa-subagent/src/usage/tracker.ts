import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * 各家模型的 prompt cache 计费规则（单位：$ / 1M tokens，2026-12 数据）。
 *
 * 命中折扣不是行业默认 10x，每家差异不小：
 * - Claude（5.5 系列）：cache read = 5%～10% input；write 5min = 125%、1h = 200%
 * - OpenAI（GPT-6.2 / 6 系列）：自动缓存，30min write = 125%、12h = 250%，cache read = 5%～10% input
 * - Gemini（4 系列）：implicit cache read = 5% input（95% 折扣，无写入/存储费）；Gemini 3.x 为 10% input
 * - DeepSeek（V4 / V4.1 系列）：自动缓存，hit 约 2%～3.3% miss，无写入费；下列为 peak 标准价，非高峰（UTC 工作日外及节假日）5 折
 * - Qwen（Qwen4 / 3.8 / 3.7）：implicit hit 约 5%～10%，explicit 写入按 TTL 另算（这里按 implicit 无写入费计）
 * - Kimi（K3 系列）：自动/显式 cache hit = 10% miss
 * - Doubao（Seed 2.1 系列）：RMB 计价折算 USD（¥6/¥30/¥1.20 per 1M），cache hit = 20% miss
 *
 * 加新模型直接扩这张表就行。
 */
export interface ModelPricing {
  input: number;       // $ / 1M input tokens (cache miss)
  output: number;      // $ / 1M output tokens
  cacheWrite: number;  // $ / 1M tokens written to cache
  cacheRead: number;   // $ / 1M tokens read from cache (hit)
}

export const PRICE_TABLE: Record<string, ModelPricing> = {
  // Anthropic（Claude 5.5 系列）
  'claude-opus-5-5':      { input: 4.00,  output: 20.00, cacheWrite: 5.00,  cacheRead: 0.20 },
  'claude-sonnet-5-5':    { input: 2.00,  output: 10.00, cacheWrite: 2.50,  cacheRead: 0.10 },
  'claude-haiku-5-5':     { input: 0.10,  output: 0.50,  cacheWrite: 0.125, cacheRead: 0.01 },
  // OpenAI（GPT-6.2 / GPT-6 系列；30min cache write 1.25x）
  'gpt-6.2-astra':        { input: 8.00,  output: 40.00, cacheWrite: 10.00, cacheRead: 0.40 },
  'gpt-6.2-sol':          { input: 2.00,  output: 10.00, cacheWrite: 2.50,  cacheRead: 0.10 },
  'gpt-6-luna':           { input: 0.10,  output: 0.50,  cacheWrite: 0.125, cacheRead: 0.01 },
  // Google（Gemini 4 系列 & 3.8 Flash）
  'gemini-4-carbon':      { input: 4.00,  output: 20.00, cacheWrite: 4.00,  cacheRead: 0.20 },
  'gemini-4-neon':        { input: 3.00,  output: 15.00, cacheWrite: 3.00,  cacheRead: 0.15 },
  'gemini-4-hydrogen':    { input: 1.50,  output: 7.50,  cacheWrite: 1.50,  cacheRead: 0.075 },
  'gemini-3.8-flash':     { input: 1.50,  output: 7.50,  cacheWrite: 1.50,  cacheRead: 0.15 },
  // 国产（DeepSeek peak 标准价；Qwen 新加坡国际版；Kimi K3；Doubao Seed 2.1 按 RMB 折算）
  'deepseek-v4-pro':      { input: 1.32,  output: 3.96,  cacheWrite: 1.32,  cacheRead: 0.044 },
  'deepseek-flash':       { input: 0.30,  output: 1.20,  cacheWrite: 0.30,  cacheRead: 0.006 },
  'qwen4-max':            { input: 1.50,  output: 4.50,  cacheWrite: 1.50,  cacheRead: 0.075 },
  'qwen3.7-plus':         { input: 0.40,  output: 1.60,  cacheWrite: 0.40,  cacheRead: 0.04 },
  'qwen3.8-flash':        { input: 0.15,  output: 0.47,  cacheWrite: 0.15,  cacheRead: 0.016 },
  'kimi-k3':              { input: 3.00,  output: 15.00, cacheWrite: 3.00,  cacheRead: 0.30 },
  'doubao-seed-2-1-pro':  { input: 0.86,  output: 4.29,  cacheWrite: 0.86,  cacheRead: 0.172 },
  'doubao-seed-2-1-lite': { input: 0.12,  output: 0.39,  cacheWrite: 0.12,  cacheRead: 0.024 },
  // 课程内 mock，用 Haiku 4.5 同档价格
  'mock-model':           { input: 1.00,  output: 5.00,  cacheWrite: 1.25,  cacheRead: 0.10 },
};

export interface StepUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface StepRecord extends StepUsage {
  ts: number;
  model: string;
  cost: number;
}

export class UsageTracker {
  private steps: StepRecord[] = [];
  private logPath?: string;

  constructor(logPath?: string) {
    this.logPath = logPath;
    if (logPath) mkdirSync(dirname(logPath), { recursive: true });
  }

  record(model: string, usage: StepUsage): StepRecord {
    const cost = computeCost(model, usage);
    const record: StepRecord = { ts: Date.now(), model, cost, ...usage };
    this.steps.push(record);

    if (this.logPath) {
      appendFileSync(this.logPath, JSON.stringify(record) + '\n');
    }
    return record;
  }

  totals() {
    const t = this.steps.reduce(
      (a, s) => ({
        inputTokens: a.inputTokens + s.inputTokens,
        outputTokens: a.outputTokens + s.outputTokens,
        cacheReadTokens: a.cacheReadTokens + s.cacheReadTokens,
        cacheWriteTokens: a.cacheWriteTokens + s.cacheWriteTokens,
        cost: a.cost + s.cost,
      }),
      { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0 },
    );
    const totalInputLike = t.inputTokens + t.cacheReadTokens + t.cacheWriteTokens;
    const hitRate = totalInputLike > 0 ? t.cacheReadTokens / totalInputLike : 0;
    // 没有 cache 时的"假想成本"：把所有 input-like token 当成 miss 全付
    const baselineCost = (() => {
      let c = 0;
      for (const s of this.steps) {
        const p = PRICE_TABLE[s.model] || PRICE_TABLE['mock-model'];
        const inputLike = s.inputTokens + s.cacheReadTokens + s.cacheWriteTokens;
        c += (inputLike * p.input) / 1_000_000;
        c += (s.outputTokens * p.output) / 1_000_000;
      }
      return c;
    })();
    return { ...t, hitRate, baselineCost, savedCost: baselineCost - t.cost, steps: this.steps.length };
  }

  recent(n: number): StepRecord[] {
    return this.steps.slice(-n);
  }
}

export function computeCost(model: string, usage: StepUsage): number {
  const p = PRICE_TABLE[model] || PRICE_TABLE['mock-model'];
  return (
    (usage.inputTokens * p.input
      + usage.outputTokens * p.output
      + usage.cacheReadTokens * p.cacheRead
      + usage.cacheWriteTokens * p.cacheWrite)
    / 1_000_000
  );
}

/**
 * 把 AI SDK 返回的 usage 对象规范化成四类 token。
 *
 * AI SDK v7 将输入细分标准化到 `usage.inputTokenDetails`（`noCacheTokens` / `cacheReadTokens` / `cacheWriteTokens`）；
 * 同时保留对旧版顶层 `cachedInputTokens`、`raw.prompt_tokens_details` 以及 `providerMetadata` 的兜底兼容。
 */
export function normalizeUsage(usage: any): StepUsage {
  if (!usage) return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

  const details = usage.inputTokenDetails;

  const cacheRead =
    details?.cacheReadTokens                                       // AI SDK v7 标准字段
    ?? usage.cachedInputTokens                                     // AI SDK v5/v6 标准字段
    ?? usage.raw?.prompt_tokens_details?.cached_tokens             // OpenAI 兼容原始响应
    ?? usage.providerMetadata?.openai?.cachedTokens                // 旧版 provider 元数据
    ?? 0;

  const cacheWrite =
    details?.cacheWriteTokens                                      // AI SDK v7 标准字段
    ?? usage.cacheCreationInputTokens                              // Anthropic SDK 直接挂顶层
    ?? usage.providerMetadata?.anthropic?.cacheCreationInputTokens // AI SDK 走 provider 元数据
    ?? 0;

  // AI SDK v7 直接提供未命中缓存的 noCacheTokens；旧版本则需要从 inputTokens 中减去 cacheRead
  let inputTokens: number;
  if (details?.noCacheTokens != null) {
    inputTokens = details.noCacheTokens;
  } else {
    inputTokens = usage.inputTokens ?? 0;
    if (cacheRead && inputTokens >= cacheRead) inputTokens -= cacheRead;
  }

  return {
    inputTokens: Math.max(0, inputTokens),
    outputTokens: usage.outputTokens ?? 0,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
  };
}

