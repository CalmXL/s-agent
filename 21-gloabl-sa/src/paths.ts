import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const APP_DIR_NAME = ".super-agent";
export const PROJECT_CONFIG_FILENAME = "super-agent.config.json";

export interface RuntimePaths {
  appHome: string;
  workspaceDir: string;
  projectSlug: string;
  projectStateDir: string;
  globalConfigPath: string;
  globalEnvPath: string;
  globalSkillsDir: string;
  projectConfigPath: string | undefined;
  projectEnvPath: string;
  projectSkillsDirs: string[];
  sessionsDir: string;
}

export function getAppHome(): string {
  const override = process.env.SUPER_AGENT_HOME?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(os.homedir(), APP_DIR_NAME);
}

export function resolveWorkspaceDir(cwdArg?: string): string {
  const raw = cwdArg ? path.resolve(cwdArg) : process.cwd();
  try {
    return fs.realpathSync(raw);
  } catch {
    return raw;
  }
}

export function getProjectSlug(workspaceDir: string): string {
  const normalized = resolveWorkspaceDir(workspaceDir);
  const baseName = path
    .basename(normalized)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "workspace";
  const hash = createHash("sha256")
    .update(normalized)
    .digest("hex")
    .slice(0, 8);
  return `${baseName}-${hash}`;
}

export function findProjectConfigPath(workspaceDir: string): string | undefined {
  const candidates = [
    path.join(workspaceDir, APP_DIR_NAME, "config.json"),
    path.join(workspaceDir, PROJECT_CONFIG_FILENAME),
  ];
  return candidates.find((p) => fs.existsSync(p));
}

export function resolveRuntimePaths(cwdArg?: string): RuntimePaths {
  const appHome = getAppHome();
  const workspaceDir = resolveWorkspaceDir(cwdArg);
  const projectSlug = getProjectSlug(workspaceDir);
  const projectStateDir = path.join(appHome, "projects", projectSlug);

  return {
    appHome,
    workspaceDir,
    projectSlug,
    projectStateDir,
    globalConfigPath: path.join(appHome, "config.json"),
    globalEnvPath: path.join(appHome, ".env"),
    globalSkillsDir: path.join(appHome, "skills"),
    projectConfigPath: findProjectConfigPath(workspaceDir),
    projectEnvPath: path.join(workspaceDir, ".env"),
    projectSkillsDirs: [
      path.join(workspaceDir, ".skills"),
      path.join(workspaceDir, APP_DIR_NAME, "skills"),
    ],
    sessionsDir: path.join(projectStateDir, "sessions"),
  };
}

/**
 * 将配置中的状态目录/文件路径解析为实际磁盘路径。
 * 当配置仍为默认值时，落到全局项目隔离目录 projectStateDir，避免污染目标项目；
 * 当用户显式配置了自定义路径时，按绝对路径或相对 workspaceDir 解析。
 */
export function resolveManagedPath(
  configured: string | undefined,
  defaultSentinels: string[],
  stateSubPath: string,
  paths: RuntimePaths,
): string {
  const value = configured?.trim();
  if (!value || defaultSentinels.includes(value)) {
    return stateSubPath
      ? path.join(paths.projectStateDir, stateSubPath)
      : paths.projectStateDir;
  }
  if (path.isAbsolute(value)) {
    return value;
  }
  return path.resolve(paths.workspaceDir, value);
}
