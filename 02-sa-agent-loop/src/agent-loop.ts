import {streamText, type ModelMessage} from 'ai';
import {appendFile, mkdir} from 'node:fs/promises';
import {join} from 'node:path';

const MAX_STEPS = 10;

// 安全序列化：只把真正的循环引用替换为 '[Circular]'，
// 共享引用（同一对象被多处引用，如 finalStep 与 streamParts）正常序列化
function safeStringify(value: unknown): string {
  const ancestors: object[] = [];
  return JSON.stringify(value, function (this: unknown, _key, val) {
    if (typeof val === 'bigint') return val.toString();
    if (typeof val !== 'object' || val === null) return val;
    // 弹出已离开的分支，保持祖先链 = 当前路径
    while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) {
      ancestors.pop();
    }
    if (ancestors.includes(val)) return '[Circular]';
    ancestors.push(val);
    return val;
  });
}

export async function agentLoop(
  model: any,
  tools: any,
  messages: ModelMessage[],
  instructions: string,
) {
  // 每轮对话生成一个独立的日志文件，完整记录这条链路
  const logDir = join(process.cwd(), 'logs');
  await mkdir(logDir, {recursive: true});
  const logFile = join(
    logDir,
    `agent-loop-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`,
  );

  const writeLog = (entry: Record<string, unknown>) =>
    appendFile(
      logFile,
      safeStringify({ts: new Date().toISOString(), ...entry}) + '\n',
    );

  await writeLog({type: 'session-start', instructions, messages});

  let step = 0;

  try {
    while (step < MAX_STEPS) {
      step++;
      console.log(`\n--- Step ${step} ---`);

      // 记录发给模型的完整上下文快照（此时尚未追加本步响应）
      const requestMessages = safeStringify(messages);

      const result = streamText({
        model,
        instructions,
        tools,
        messages,
        // 记录模型返回的原始 chunk（provider 级别的 SSE 数据）
        includeRawChunks: true,
        // 不设 stopWhen，每次只跑一步
      });

      let hasToolCall = false;
      let fullText = '';
      const rawParts: unknown[] = [];

      // fullStream 比 stream 多出 start/finish/raw 等事件，
      // switch 只处理需要打印的，其余全部收集进日志
      for await (const part of result.fullStream) {
        // 收集所有原始流事件，不只看上面 switch 处理的三种
        rawParts.push(part);

        switch (part.type) {
          case 'text-delta':
            process.stdout.write(part.text);
            fullText += part.text;
            break;

          case 'tool-call':
            hasToolCall = true;
            console.log(
              `  [调用: ${part.toolName}(${JSON.stringify(part.input)})]`,
            );
            break;

          case 'tool-result':
            console.log(`  [结果: ${JSON.stringify(part.output)}]`);
            break;
        }
      }

      // 拿到这一步的完整结果，追加到消息历史
      const finalStep = await result.finalStep;
      messages.push(...finalStep.response.messages);

      // 每一步的完整信息落盘：请求快照 / 原始流事件 / 最终响应 / token 用量
      await writeLog({
        type: 'step',
        step,
        request: {
          instructions,
          messages: JSON.parse(requestMessages),
        },
        streamParts: rawParts,
        finalStep,
        totalUsage: await (result as any).usage,
        continued: hasToolCall,
      });

      // 退出条件：模型没有调用任何工具，说明它认为可以直接回复了
      if (!hasToolCall) {
        if (fullText) console.log();
        break;
      }

      // 还有工具调用 → 继续循环，让模型看到工具结果后继续思考
      console.log('  → 模型还在工作，继续下一步...');
    }
  } catch (error) {
    await writeLog({type: 'error', step, error: String(error)});
    throw error;
  }

  if (step >= MAX_STEPS) {
    console.log('\n[达到最大步数限制，强制停止]');
  }

  await writeLog({
    type: 'session-end',
    steps: step,
    stopReason: step >= MAX_STEPS ? 'max-steps' : 'natural',
    messages,
  });

  console.log(`\n[完整链路日志已保存: ${logFile}]`);
}
