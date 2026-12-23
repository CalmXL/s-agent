import { streamText, type ModelMessage } from "ai";
import { prepareContextForModel } from "../context/context-pipeline.js";
import { TokenTracker, type DefenseConfig } from "../context/defense.js";
import { ToolRegistry } from "../tools/registry.js";
import { normalizeUsage, UsageTracker } from "../usage/tracker.js";
import {
  detect,
  recordCall,
  recordResult,
  resetHistory,
} from "./loop-detection.js";
import { calculateDelay, isRetryable } from "./retry.js";

export interface BudgetState {
  used: number;
  limit: number;
}

export interface AgentLoopContextOptions {
  timestamps?: Map<number, number>;
  tracker?: TokenTracker;
  usageTracker?: UsageTracker;
  defenseConfig?: DefenseConfig;
  abortSignal?: AbortSignal;
}

const MAX_STEPS = 30;
const MAX_RETRIES = 3;

function getAbortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  return new Error(typeof reason === "string" && reason ? reason : "任务已取消");
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw getAbortError(signal);
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(getAbortError(signal));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(getAbortError(signal!));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function agentLoop(
  model: any,
  register: ToolRegistry,
  messages: ModelMessage[],
  instructions: string,
  budget: BudgetState,
  contextOpts?: AgentLoopContextOptions,
) {
  let step = 0;
  resetHistory();

  while (step < MAX_STEPS) {
    throwIfAborted(contextOpts?.abortSignal);
    step++;
    console.log(`\n--- Step ${step} ---`);

    // 步前即时防线：确保每次发给模型的消息都经过单条截断与 TTL 修剪，防止单轮多步工具调用撑爆上下文
    let modelMessages = messages;
    if (contextOpts?.timestamps) {
      const preDefense = prepareContextForModel(
        messages,
        contextOpts.timestamps,
        contextOpts.defenseConfig,
      );
      modelMessages = preDefense.messages;
      if (
        preDefense.truncated > 0 ||
        preDefense.compacted > 0 ||
        preDefense.softPruned > 0 ||
        preDefense.hardPruned > 0
      ) {
        console.log(
          `  [步前防线] 截断:${preDefense.truncated} 预算清理:${preDefense.compacted} 软修剪:${preDefense.softPruned} 硬清除:${preDefense.hardPruned} (~${preDefense.tokenEstimate} tokens)`,
        );
      }
    }

    let hasToolCall = false;
    let fullText = "";
    let shouldBreak = false;
    let lastToolCall: { name: string; input: unknown } | null = null;
    let stepResponse: Awaited<
      ReturnType<typeof streamText>["finalStep"]
    >["response"];
    let stepUsage: Awaited<ReturnType<typeof streamText>["usage"]>;
    let stepProviderMetadata: Awaited<
      ReturnType<typeof streamText>["finalStep"]
    >["providerMetadata"];
    const tools = register.toAISDKFormat();

    // 步骤级重试：包裹整个 stream 消费过程
    for (let attempt = 1; ; attempt++) {
      let lastStreamError: unknown = null;
      try {
        const result = await streamText({
          model,
          instructions,
          tools,
          messages: modelMessages,
          maxRetries: 0,
          abortSignal: contextOpts?.abortSignal,
          onError: ({ error }) => {
            lastStreamError = error;
            console.log(error);
          },
        });

        for await (const part of result.stream) {
          switch (part.type) {
            case "text-delta":
              process.stdout.write(part.text);
              fullText += part.text;
              break;

            case "tool-call": {
              hasToolCall = true;
              lastToolCall = { name: part.toolName, input: part.input };
              console.log(
                `  [调用: ${part.toolName}(${JSON.stringify(part.input)})]`,
              );

              const detection = detect(part.toolName, part.input);
              if (detection.stuck) {
                console.log(`  ${detection.message}`);
                if (detection.level === "critical") {
                  shouldBreak = true;
                } else {
                  messages.push({
                    role: "user" as const,
                    content: `[系统提醒] ${detection.message}。请换一个思路解决问题，不要重复同样的操作。`,
                  });
                  contextOpts?.timestamps?.set(messages.length - 1, Date.now());
                }
              }
              recordCall(part.toolName, part.input);
              break;
            }

            case "tool-result":
              console.log(`  [结果: ${JSON.stringify(part.output)}]`);
              if (lastToolCall) {
                recordResult(
                  lastToolCall.name,
                  lastToolCall.input,
                  part.output,
                );
              }
              break;
          }
        }

        const finalStep = await result.finalStep;
        stepResponse = finalStep.response;
        stepUsage = await result.usage;
        stepProviderMetadata = finalStep.providerMetadata;
        break;
      } catch (error) {
        console.log("🚀 ~ agentLoop ~ error:", error);
        if (contextOpts?.abortSignal?.aborted) {
          throw getAbortError(contextOpts.abortSignal);
        }
        const rootError = lastStreamError ?? error;
        if (attempt > MAX_RETRIES || !isRetryable(rootError)) throw rootError;
        const delay = calculateDelay(attempt);
        console.log(
          `  [重试] 第 ${attempt}/${MAX_RETRIES} 次失败，${delay}ms 后重试...`,
        );
        await sleepWithAbort(delay, contextOpts?.abortSignal);
        hasToolCall = false;
        fullText = "";
        shouldBreak = false;
        lastToolCall = null;
      }
    }

    if (shouldBreak) {
      console.log("\n[循环检测触发，Agent 已停止]");
      break;
    }

    const now = Date.now();
    for (const msg of stepResponse!.messages) {
      messages.push(msg);
      contextOpts?.timestamps?.set(messages.length - 1, now);
    }

    // 用 API 返回的精确 inputTokens 校准 TokenTracker
    const inp = stepUsage.inputTokens ?? 0;
    const out = stepUsage.outputTokens ?? 0;
    if (contextOpts?.tracker && inp > 0) {
      contextOpts.tracker.updateFromAPI(inp);
    }

    // 成本与 Prompt Cache 追踪
    if (contextOpts?.usageTracker) {
      const normalized = normalizeUsage({
        ...stepUsage,
        providerMetadata: stepProviderMetadata,
      });
      const record = contextOpts.usageTracker.record(
        model?.modelId ?? "mock-model",
        normalized,
      );
      if (normalized.cacheReadTokens > 0) {
        const totalIn =
          normalized.inputTokens +
          normalized.cacheReadTokens +
          normalized.cacheWriteTokens;
        const hitPct =
          totalIn > 0
            ? Math.round((normalized.cacheReadTokens / totalIn) * 100)
            : 0;
        console.log(
          `  [Cache 命中] 读取: ${normalized.cacheReadTokens} tokens (${hitPct}%), 写入: ${normalized.cacheWriteTokens} tokens, 未命中: ${normalized.inputTokens} tokens, 本步费用: $${record.cost.toFixed(6)}`,
        );
      }
    }

    // Token 预算追踪: budget 由调用方持有，跨轮持续累计
    budget.used += inp + out;
    const pct = Math.round((budget.used / budget.limit) * 100);
    console.log(`  [Token] ${budget.used}/${budget.limit} (${pct}%)`);
    if (budget.used > budget.limit) {
      console.log("\n[Token 预算耗尽，强制停止]");
      break;
    }

    if (!hasToolCall) {
      if (fullText) console.log();
      break;
    }

    console.log("  → 继续下一步...");
  }

  if (step >= MAX_STEPS) {
    console.log("\n[达到最大步数限制，强制停止]");
  }
}
