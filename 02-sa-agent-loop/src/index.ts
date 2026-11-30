import dotenv from 'dotenv';
dotenv.config({override: true});
import {streamText, type ModelMessage} from 'ai';
import {createOpenAI} from '@ai-sdk/openai';
import {createMockModel} from './mock-model';
import {createInterface} from 'node:readline';
import {calculatorTool, weatherTool} from './tools/utility-tools';
import {agentLoop} from './agent-loop';

const deepseek = createOpenAI({
  baseURL: 'https://api.deepseek.com',
  apiKey: process.env.DASHSCOPE_API_KEY,
});

const model = process.env.DASHSCOPE_API_KEY
  ? deepseek.chat('deepseek-flash')
  : createMockModel();

const tools = {
  get_weather: weatherTool,
  calculator: calculatorTool,
};

const INSTRUCTIONS = `你是 Super Agent，一个有工具调用能力的 AI 助手。
需要查询信息时，主动使用工具，不要编造数据。
回答要简洁直接。`;

const messages: ModelMessage[] = [];

const rl = createInterface({
  input: process.stdin,
  output: process.stdout,
});

function ask() {
  rl.question('\nYou: ', async (input) => {
    const trimmed = input.trim();
    if (!trimmed || trimmed === 'exit') {
      console.log('Bye!');
      rl.close();
      return;
    }

    messages.push({role: 'user', content: trimmed});

    await agentLoop(model, tools, messages, INSTRUCTIONS);

    ask();
  });
}

console.log('Super Agent v0.2 — Agent Loop (type "exit" to quit)\n');
ask();
