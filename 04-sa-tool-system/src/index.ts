import dotenv from 'dotenv';
dotenv.config({override: true});
import {streamText, type ModelMessage} from 'ai';
import {createOpenAI} from '@ai-sdk/openai';
import {createMockModel} from './mock-model';
import {createInterface} from 'node:readline';
import {calculatorTool, weatherTool} from './tools/utility-tools';
import {agentLoop, BudgetState} from './agent-loop';
import { ToolRegistry } from './tool-registry';
import { allTools } from './tools';

const deepseek = createOpenAI({
  baseURL: 'https://api.deepseek.com',
  apiKey: process.env.DASHSCOPE_API_KEY,
});
const model = process.env.DASHSCOPE_API_KEY
  ? deepseek.chat('deepseek-flash')
  : createMockModel();

const registry = new ToolRegistry();
registry.register(...allTools);

console.log(`已注册 ${registry.getAll().length} 个工具`);

for (const tool of registry.getAll()) {
  const flags = [
    tool.isConcurrencySafe ? '可并发' : '串行',
    tool.isReadOnly ? '只读' : '读写'
  ].join(', ');

  console.log(` - ${tool.name} (${flags})`);
}

const INSTRUCTIONS = `你是 Super Agent，一个有工具调用能力的 AI 助手。
需要查询信息时，主动使用工具，不要编造数据。
回答要简洁直接。`;

const messages: ModelMessage[] = [];
// 预算由调用方持有，跨轮持续累计——agentLoop 只负责消费它
const budget: BudgetState = {used: 0, limit: 15000};
const rl = createInterface({input: process.stdin, output: process.stdout});

function ask() {
  rl.question('\nYou: ', async (input) => {
    const trimmed = input.trim();
    if (!trimmed || trimmed === 'exit') {
      console.log('Bye!');
      rl.close();
      return;
    }

    messages.push({role: 'user', content: trimmed});

    await agentLoop(model, registry, messages, INSTRUCTIONS, budget);

    ask();
  });
}

console.log('Super Agent v0.4 — tool system (type "exit" to quit)\n');
ask();
