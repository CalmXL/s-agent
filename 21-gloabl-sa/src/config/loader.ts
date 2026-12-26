import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import {
  PROJECT_CONFIG_FILENAME,
  resolveRuntimePaths,
  type RuntimePaths,
} from '../paths.js';
import { SuperAgentConfigSchema, type SuperAgentConfig } from './schema.js';

export const CONFIG_FILE = PROJECT_CONFIG_FILENAME;

const ENV_VAR_RE = /\$\{([A-Z_][A-Z0-9_]*)\}/g;

export interface CliConfigOverrides {
  modelName?: string;
  role?: SuperAgentConfig['security']['defaultRole'];
  sessionId?: string;
}

export interface LoadConfigOptions {
  paths?: RuntimePaths;
  explicitConfigPath?: string;
  cliOverrides?: CliConfigOverrides;
}

export interface LoadedConfigResult {
  config: SuperAgentConfig;
  sources: string[];
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function deepMerge(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    const existing = result[key];
    if (isPlainObject(existing) && isPlainObject(value)) {
      result[key] = deepMerge(existing, value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

function substituteEnvVars(obj: unknown): unknown {
  if (typeof obj === 'string') {
    return obj.replace(ENV_VAR_RE, (match, name) => {
      const val = process.env[name];
      if (val === undefined) {
        console.warn(`  ⚠ 环境变量 ${name} 未设置，保留原值`);
        return match;
      }
      return val;
    });
  }
  if (Array.isArray(obj)) return obj.map(substituteEnvVars);
  if (isPlainObject(obj)) {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      result[key] = substituteEnvVars(value);
    }
    return result;
  }
  return obj;
}

/**
 * 分层加载环境变量：
 * 优先级：当前 Shell 环境变量 > 项目级 .env > 全局 ~/.super-agent/.env
 */
export function loadEnvFiles(paths: RuntimePaths): string[] {
  const shellKeys = new Set(Object.keys(process.env));
  const candidates = [paths.globalEnvPath, paths.projectEnvPath];
  const seen = new Set<string>();
  const loaded: string[] = [];

  for (const envPath of candidates) {
    const resolved = path.resolve(envPath);
    if (seen.has(resolved) || !fs.existsSync(resolved)) continue;
    seen.add(resolved);

    try {
      const parsed = dotenv.parse(fs.readFileSync(resolved, 'utf-8'));
      for (const [key, val] of Object.entries(parsed)) {
        if (!shellKeys.has(key)) {
          process.env[key] = val;
        }
      }
      loaded.push(resolved);
    } catch (err) {
      console.warn(
        `  ⚠ 读取环境变量文件 ${resolved} 失败: ${(err as Error).message}`,
      );
    }
  }

  return loaded;
}

function readJsonFile(filePath: string): Record<string, unknown> {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch (err) {
    console.error(`  ✗ 解析 ${filePath} 失败: ${(err as Error).message}`);
    process.exit(1);
  }
  if (!isPlainObject(raw)) {
    console.error(`  ✗ 配置文件 ${filePath} 顶层必须是 JSON 对象`);
    process.exit(1);
  }
  return raw;
}

export function loadLayeredConfig(
  options: LoadConfigOptions = {},
): LoadedConfigResult {
  const paths = options.paths ?? resolveRuntimePaths();
  const candidates: Array<{ filePath: string; required: boolean }> = [];

  if (fs.existsSync(paths.globalConfigPath)) {
    candidates.push({ filePath: paths.globalConfigPath, required: false });
  }
  if (paths.projectConfigPath && fs.existsSync(paths.projectConfigPath)) {
    candidates.push({ filePath: paths.projectConfigPath, required: false });
  }
  if (options.explicitConfigPath) {
    candidates.push({
      filePath: path.resolve(options.explicitConfigPath),
      required: true,
    });
  }

  const seen = new Set<string>();
  const sources: string[] = [];
  let merged: Record<string, unknown> = {};

  for (const item of candidates) {
    const resolved = path.resolve(item.filePath);
    if (seen.has(resolved)) continue;
    seen.add(resolved);

    if (!fs.existsSync(resolved)) {
      if (item.required) {
        console.error(`  ✗ 指定的配置文件不存在: ${resolved}`);
        process.exit(1);
      }
      continue;
    }

    const raw = readJsonFile(resolved);
    merged = deepMerge(merged, raw);
    sources.push(resolved);
  }

  if (options.cliOverrides) {
    const overrideObj: Record<string, unknown> = {};
    if (options.cliOverrides.modelName) {
      overrideObj.model = { name: options.cliOverrides.modelName };
    }
    if (options.cliOverrides.role) {
      overrideObj.security = { defaultRole: options.cliOverrides.role };
    }
    if (options.cliOverrides.sessionId) {
      overrideObj.session = { id: options.cliOverrides.sessionId };
    }
    merged = deepMerge(merged, overrideObj);
  }

  if (sources.length === 0) {
    console.log(
      `  未找到配置文件（全局 ${paths.globalConfigPath} 或项目配置），使用默认配置`,
    );
    console.log('  运行 super-agent init 生成全局配置文件\n');
    const fallback = SuperAgentConfigSchema.parse(merged);
    return { config: fallback, sources };
  }

  const substituted = substituteEnvVars(merged);
  const result = SuperAgentConfigSchema.safeParse(substituted);
  if (!result.success) {
    console.error('  ✗ 配置文件校验失败:');
    for (const issue of result.error.issues) {
      console.error(`    ${issue.path.join('.')}: ${issue.message}`);
    }
    process.exit(1);
  }

  for (const src of sources) {
    console.log(`  ✓ 已加载配置: ${src}`);
  }
  return { config: result.data, sources };
}

export function loadConfig(configPath?: string): SuperAgentConfig {
  return loadLayeredConfig(
    configPath ? { explicitConfigPath: configPath } : {},
  ).config;
}
