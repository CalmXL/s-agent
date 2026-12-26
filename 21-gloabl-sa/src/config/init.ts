import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import {
  PROJECT_CONFIG_FILENAME,
  resolveRuntimePaths,
  type RuntimePaths,
} from '../paths.js';
import type { SuperAgentConfig } from './schema.js';

interface ProviderPreset {
  provider: SuperAgentConfig['model']['provider'];
  label: string;
  defaultBaseURL: string;
  envKey: string;
  models: Array<{ name: string; desc: string }>;
}

const PROVIDER_PRESETS: Record<string, ProviderPreset> = {
  '1': {
    provider: 'dashscope',
    label: 'DashScope (通义千问)',
    defaultBaseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    envKey: 'DASHSCOPE_API_KEY',
    models: [
      { name: 'qwen-plus-latest', desc: '推荐，均衡' },
      { name: 'qwen-turbo-latest', desc: '快速，便宜' },
      { name: 'qwen-max-latest', desc: '最强，贵' },
    ],
  },
  '2': {
    provider: 'deepseek',
    label: 'DeepSeek',
    defaultBaseURL: 'https://api.deepseek.com/v1',
    envKey: 'DEEPSEEK_API_KEY',
    models: [
      { name: 'deepseek-chat', desc: '推荐，通用对话' },
      { name: 'deepseek-reasoner', desc: '深度推理' },
    ],
  },
  '3': {
    provider: 'openai',
    label: 'OpenAI',
    defaultBaseURL: 'https://api.openai.com/v1',
    envKey: 'OPENAI_API_KEY',
    models: [
      { name: 'gpt-4o-mini', desc: '快速，高性价比' },
      { name: 'gpt-4o', desc: '通用旗舰' },
    ],
  },
  '4': {
    provider: 'custom',
    label: 'Custom (自定义 OpenAI 兼容接口)',
    defaultBaseURL: '',
    envKey: 'CUSTOM_API_KEY',
    models: [],
  },
};

function upsertEnvFile(entries: Record<string, string>, envPath: string): void {
  const keys = Object.keys(entries);
  if (keys.length === 0) return;

  fs.mkdirSync(path.dirname(envPath), { recursive: true });

  const existingLines = fs.existsSync(envPath)
    ? fs.readFileSync(envPath, 'utf-8').split(/\r?\n/)
    : [];

  const updatedKeys = new Set<string>();
  const nextLines = existingLines.map((line) => {
    const match = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=/);
    if (match && match[1] in entries) {
      updatedKeys.add(match[1]);
      return `${match[1]}=${entries[match[1]]}`;
    }
    return line;
  });

  // 移除末尾多余空行再追加新项
  while (nextLines.length > 0 && nextLines[nextLines.length - 1] === '') {
    nextLines.pop();
  }

  for (const key of keys) {
    if (!updatedKeys.has(key)) {
      nextLines.push(`${key}=${entries[key]}`);
    }
  }

  fs.writeFileSync(envPath, nextLines.join('\n') + '\n', {
    encoding: 'utf-8',
    mode: 0o600,
  });
}

export interface RunInitOptions {
  local?: boolean;
  paths?: RuntimePaths;
}

export async function runInit(options: RunInitOptions = {}) {
  const paths = options.paths ?? resolveRuntimePaths();
  const isLocal = Boolean(options.local);
  const configPath = isLocal
    ? path.join(paths.workspaceDir, PROJECT_CONFIG_FILENAME)
    : paths.globalConfigPath;
  const envPath = isLocal ? paths.projectEnvPath : paths.globalEnvPath;

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q: string): Promise<string> =>
    new Promise((resolve) => {
      console.log(q);
      rl.question('  > ', (ans) => resolve(ans.trim()));
    });

  const askYesNo = async (q: string, defaultYes = false): Promise<boolean> => {
    const hint = defaultYes ? '(Y/n)' : '(y/N)';
    const ans = (await ask(`${q} ${hint}: `)).toLowerCase();
    if (!ans) return defaultYes;
    return ans === 'y' || ans === 'yes';
  };

  const askInt = async (
    q: string,
    defaultVal: number,
    min: number,
    max: number,
  ): Promise<number> => {
    const raw = await ask(`${q} [${defaultVal}]: `);
    if (!raw) return defaultVal;
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
      console.log(`  ⚠ 输入超出范围 (${min}-${max})，使用默认值 ${defaultVal}`);
      return defaultVal;
    }
    return parsed;
  };

  try {
    console.log(
      `\n  Super Agent 初始化向导（${isLocal ? '项目级配置' : '全局配置'}）`,
    );
    console.log(`  配置文件目标: ${configPath}\n`);

    if (fs.existsSync(configPath)) {
      const overwrite = await askYesNo(`  ${configPath} 已存在，是否覆盖?`, false);
      if (!overwrite) {
        console.log('  已取消\n');
        return;
      }
    }

    const envEntries: Record<string, string> = {};

    // ── 1. 模型配置 ──────────────────────────
    console.log('\n  [1/6] 选择模型提供商:\n');
    for (const [key, preset] of Object.entries(PROVIDER_PRESETS)) {
      console.log(`    ${key}. ${preset.label}`);
    }
    const providerChoice = (await ask('\n  提供商 [1]: ')) || '1';
    const preset = PROVIDER_PRESETS[providerChoice] ?? PROVIDER_PRESETS['1'];

    let modelName: string;
    let baseURL = preset.defaultBaseURL;

    if (preset.models.length > 0) {
      console.log(`\n  选择 ${preset.label} 模型:\n`);
      preset.models.forEach((m, idx) => {
        console.log(`    ${idx + 1}. ${m.name.padEnd(20)} (${m.desc})`);
      });
      const modelInput = (await ask('\n  输入序号或自定义模型名 [1]: ')) || '1';
      const idx = Number.parseInt(modelInput, 10);
      if (idx >= 1 && idx <= preset.models.length) {
        modelName = preset.models[idx - 1].name;
      } else {
        modelName = modelInput;
      }
    } else {
      modelName = (await ask('\n  自定义模型名 [gpt-4o-mini]: ')) || 'gpt-4o-mini';
      baseURL =
        (await ask('  自定义 Base URL (如 https://api.example.com/v1): ')) || '';
    }

    const apiKeyInput = await ask(
      `\n  ${preset.label} API Key (留空则从环境变量 ${preset.envKey} 读取): `,
    );
    if (apiKeyInput) {
      envEntries[preset.envKey] = apiKeyInput;
    }

    // ── 2. 插件配置 ──────────────────────────
    console.log('\n  [2/6] 插件配置');
    const enableSupabase = await askYesNo('  启用 Supabase 插件?', false);
    const supabaseConfig: Record<string, string> = {};
    if (enableSupabase) {
      const supabaseUrl = await ask(
        '  SUPABASE_URL (留空则从环境变量 SUPABASE_URL 读取): ',
      );
      const supabaseKey = await ask(
        '  SUPABASE_KEY (留空则从环境变量 SUPABASE_KEY 读取): ',
      );
      supabaseConfig.supabaseUrl = '${SUPABASE_URL}';
      supabaseConfig.supabaseKey = '${SUPABASE_KEY}';
      if (supabaseUrl) envEntries.SUPABASE_URL = supabaseUrl;
      if (supabaseKey) envEntries.SUPABASE_KEY = supabaseKey;
    }

    // ── 3. 飞书 Channel ──────────────────────
    console.log('\n  [3/6] Channel 配置');
    const enableFeishu = await askYesNo('  启用飞书 Channel?', false);
    let feishuPort = 3000;
    if (enableFeishu) {
      const feishuAppId = await ask(
        '  飞书 App ID (留空则从环境变量 FEISHU_APP_ID 读取): ',
      );
      const feishuAppSecret = await ask(
        '  飞书 App Secret (留空则从环境变量 FEISHU_APP_SECRET 读取): ',
      );
      feishuPort = await askInt('  飞书 Webhook 监听端口', 3000, 1, 65535);
      if (feishuAppId) envEntries.FEISHU_APP_ID = feishuAppId;
      if (feishuAppSecret) envEntries.FEISHU_APP_SECRET = feishuAppSecret;
    }

    // ── 4. Sub-Agent 配置 ────────────────────
    console.log('\n  [4/6] Sub-Agent 配置');
    const maxConcurrent = await askInt('  子 Agent 最大并发数 (1-10)', 3, 1, 10);
    const maxSpawnDepth = await askInt('  子 Agent 最大嵌套深度 (0-5)', 1, 0, 5);
    const defaultTimeout = await askInt(
      '  子 Agent 默认超时时间 ms',
      60000,
      1000,
      3600000,
    );

    // ── 5. 安全配置 ──────────────────────────
    console.log('\n  [5/6] 安全配置');
    console.log('    1. owner        (完全权限，默认)');
    console.log('    2. collaborator (禁止 bash 和 cron_manage)');
    console.log('    3. guest        (仅允许只读与基础工具)');
    const roleChoice = (await ask('\n  默认角色 [1]: ')) || '1';
    const roleMap: Record<string, SuperAgentConfig['security']['defaultRole']> = {
      '1': 'owner',
      '2': 'collaborator',
      '3': 'guest',
      owner: 'owner',
      collaborator: 'collaborator',
      guest: 'guest',
    };
    const defaultRole = roleMap[roleChoice.toLowerCase()] ?? 'owner';
    const auditLog = await askYesNo('  启用文件写入审计日志 (audit-log)?', true);
    const bashTimestamp = await askYesNo(
      '  启用 bash 输出时间戳 (bash-timestamp)?',
      true,
    );

    // ── 6. 能力与存储配置 ────────────────────
    console.log('\n  [6/6] 能力与存储配置');
    const enableRag = await askYesNo('  启用 RAG 知识库?', true);
    const ragDocsDir = enableRag
      ? (await ask('  RAG 默认文档目录 [docs]: ')) || 'docs'
      : 'docs';
    const enableCron = await askYesNo('  启用 Cron 定时任务?', true);
    const sessionId = (await ask('  默认 Session ID [default]: ')) || 'default';

    // ── 生成配置 ─────────────────────────────
    const config: SuperAgentConfig = {
      version: '1.0',
      model: {
        provider: preset.provider,
        name: modelName,
        baseURL,
        apiKey: `\${${preset.envKey}}`,
      },
      plugins: [
        {
          name: 'supabase',
          enabled: enableSupabase,
          config: supabaseConfig,
        },
      ],
      channels: {
        feishu: {
          enabled: enableFeishu,
          appId: '${FEISHU_APP_ID}',
          appSecret: '${FEISHU_APP_SECRET}',
          port: feishuPort,
        },
      },
      agents: {
        maxSpawnDepth,
        maxConcurrent,
        defaultTimeout,
      },
      security: {
        defaultRole,
        auditLog,
        bashTimestamp,
      },
      memory: { dataDir: '.' },
      rag: { enabled: enableRag, docsDir: ragDocsDir, dbPath: 'knowledge.db' },
      cron: { enabled: enableCron, dataDir: '.' },
      session: { id: sessionId },
      usage: { trackingFile: '.usage/today.jsonl' },
    };

    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', 'utf-8');
    console.log(`\n  ✓ ${configPath} 已生成`);

    if (Object.keys(envEntries).length > 0) {
      upsertEnvFile(envEntries, envPath);
      console.log(`  ✓ ${envPath} 已更新（密钥已写入 .env，配置文件中仅保留环境变量引用）`);
    }

    console.log('\n  配置摘要:');
    console.log(`    模型: ${config.model.provider} / ${config.model.name}`);
    console.log(`    角色: ${config.security.defaultRole} (auditLog=${config.security.auditLog}, bashTimestamp=${config.security.bashTimestamp})`);
    console.log(`    子 Agent: 并发 ${config.agents.maxConcurrent} / 深度 ${config.agents.maxSpawnDepth} / 超时 ${config.agents.defaultTimeout}ms`);
    console.log(`    功能: RAG=${config.rag.enabled ? '开' : '关'} | Cron=${config.cron.enabled ? '开' : '关'} | Supabase=${enableSupabase ? '开' : '关'} | Feishu=${enableFeishu ? '开' : '关'}`);
    console.log(`    会话: ${config.session.id}`);
    console.log('\n  在任意项目目录下启动 Agent: super-agent (或 sa)\n');
  } finally {
    rl.close();
  }
}
