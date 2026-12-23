import type {
  CronJobConfig,
  CronJobState,
  CronTaskRole,
  RunLog,
  JobPayload,
  ScheduleType,
} from "./types.js";
import {
  parseSchedule,
  getNextCronTime,
  MAX_SCHEDULE_DELAY_MS,
} from "./parser.js";
import { CronStore } from "./store.js";

const QUOTES = [
  "\u201C知之为知之，不知为不知，是知也。\u201D \u2014\u2014 孔子",
  "\u201C学而不思则罔，思而不学则殆。\u201D \u2014\u2014 孔子",
  "\u201C千里之行，始于足下。\u201D \u2014\u2014 老子",
  "\u201C天行健，君子以自强不息。\u201D \u2014\u2014 《周易》",
  "\u201C不积跬步，无以至千里。\u201D \u2014\u2014 荀子",
  "\u201CStay hungry, stay foolish.\u201D \u2014\u2014 Steve Jobs",
  "\u201CThe best way to predict the future is to invent it.\u201D \u2014\u2014 Alan Kay",
  "\u201CTalk is cheap. Show me the code.\u201D \u2014\u2014 Linus Torvalds",
  "\u201CSimplicity is the ultimate sophistication.\u201D \u2014\u2014 Leonardo da Vinci",
  "\u201CFirst, solve the problem. Then, write the code.\u201D \u2014\u2014 John Johnson",
];

export class CronTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`任务执行超时（${timeoutMs}ms）`);
    this.name = "CronTimeoutError";
  }
}

export interface CronExecutionOptions {
  signal?: AbortSignal;
  role?: CronTaskRole;
}

export interface CronExecutor {
  runAgentPrompt: (
    prompt: string,
    timeout?: number,
    options?: CronExecutionOptions,
  ) => Promise<string>;
  notify?: (message: string) => void;
}

export class CronService {
  private static readonly MAX_JOBS = 50;
  private jobs = new Map<string, CronJobState>();
  private store: CronStore;
  private executor?: CronExecutor;
  private running = false;

  constructor(baseDir = ".") {
    this.store = new CronStore(baseDir);
    this.store.init();
  }

  setExecutor(executor: CronExecutor): void {
    this.executor = executor;
  }

  load(): void {
    const configs = this.store.loadJobs();
    for (const config of configs) {
      this.jobs.set(config.id, {
        config,
        timerId: null,
        consecutiveFailures: 0,
        running: false,
      });
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    for (const state of this.jobs.values()) {
      if (state.config.enabled) this.scheduleJob(state);
    }
  }

  stop(): void {
    this.running = false;
    for (const state of this.jobs.values()) {
      if (state.timerId) {
        clearTimeout(state.timerId);
        state.timerId = null;
      }
    }
  }

  add(config: CronJobConfig): void {
    if (this.jobs.has(config.id)) throw new Error(`任务 ${config.id} 已存在`);
    if (this.jobs.size >= CronService.MAX_JOBS) {
      throw new Error(`定时任务数量已达上限（${CronService.MAX_JOBS} 个）`);
    }
    const parsed = parseSchedule(config.schedule);
    if (parsed.type === "once") {
      const diff = parsed.onceAt!.getTime() - Date.now();
      if (diff <= 0) {
        throw new Error(
          `一次性任务的执行时间 ${parsed.onceAt!.toISOString()} 已过期，无法创建`,
        );
      }
      if (diff > MAX_SCHEDULE_DELAY_MS) {
        throw new Error(
          `一次性任务的执行时间超过最大定时器延迟（${MAX_SCHEDULE_DELAY_MS}ms），无法创建`,
        );
      }
    }
    const state: CronJobState = {
      config,
      timerId: null,
      consecutiveFailures: 0,
      running: false,
    };
    this.jobs.set(config.id, state);
    this.persist();
    if (this.running && config.enabled) this.scheduleJob(state);
  }

  remove(id: string): boolean {
    const state = this.jobs.get(id);
    if (!state) return false;
    if (state.timerId) clearTimeout(state.timerId);
    this.jobs.delete(id);
    this.persist();
    return true;
  }

  enable(id: string, options?: { approve?: boolean }): boolean {
    const state = this.jobs.get(id);
    if (!state) return false;
    if (state.config.requiresApproval && !options?.approve) return false;
    if (options?.approve) delete state.config.requiresApproval;
    state.config.enabled = true;
    state.consecutiveFailures = 0;
    this.persist();
    if (this.running) this.scheduleJob(state);
    return true;
  }

  disable(id: string): boolean {
    const state = this.jobs.get(id);
    if (!state) return false;
    state.config.enabled = false;
    if (state.timerId) {
      clearTimeout(state.timerId);
      state.timerId = null;
    }
    this.persist();
    return true;
  }

  stopAll(): number {
    let stopped = 0;
    for (const state of this.jobs.values()) {
      if (state.timerId) {
        clearTimeout(state.timerId);
        state.timerId = null;
      }
      if (state.config.enabled) {
        state.config.enabled = false;
        stopped++;
      }
    }
    this.persist();
    return stopped;
  }

  list(): Array<{ config: CronJobConfig; status: string; lastRun?: RunLog }> {
    return Array.from(this.jobs.values()).map((state) => ({
      config: state.config,
      status: state.running
        ? "running"
        : !state.config.enabled
          ? "disabled"
          : state.timerId
            ? "scheduled"
            : "idle",
      lastRun: state.lastRun,
    }));
  }

  async runNow(id: string): Promise<string> {
    const state = this.jobs.get(id);
    if (!state) return `任务 ${id} 不存在`;
    if (!state.config.enabled) {
      return state.config.requiresApproval
        ? `任务 ${id} 等待用户确认，无法执行`
        : `任务 ${id} 已禁用，无法执行`;
    }
    return this.executeJob(state);
  }

  getRecentLogs(jobId?: string, limit?: number): RunLog[] {
    return this.store.getRecentLogs(jobId, limit);
  }

  private scheduleJob(state: CronJobState): void {
    if (state.timerId) {
      clearTimeout(state.timerId);
      state.timerId = null;
    }
    try {
      const parsed = parseSchedule(state.config.schedule);
      let delayMs: number;
      switch (parsed.type) {
        case "interval":
          delayMs = parsed.intervalMs!;
          break;
        case "once": {
          const onceAt = parsed.onceAt!;
          const diff = onceAt.getTime() - Date.now();
          if (diff <= 0) {
            this.notifyUser(
              `[cron] ⚠ 一次性任务 "${state.config.name}" (${state.config.id}) 的执行时间 ${onceAt.toISOString()} 已过期，任务不会执行，已自动移除。`,
            );
            this.remove(state.config.id);
            return;
          }
          delayMs = diff;
          break;
        }
        case "cron":
          delayMs = getNextCronTime(parsed.cronInstance!);
          break;
      }
      if (
        !Number.isFinite(delayMs) ||
        delayMs <= 0 ||
        delayMs > MAX_SCHEDULE_DELAY_MS
      ) {
        throw new Error(`调度延迟超出允许范围: ${delayMs}ms`);
      }
      state.timerId = setTimeout(() => {
        void this.runScheduledJob(state, parsed.type);
      }, delayMs);
    } catch (err: any) {
      this.notifyUser(
        `[cron] ✗ 任务 "${state.config.name}" (${state.config.id}) 调度失败: ${err?.message ?? err}`,
      );
    }
  }

  private async runScheduledJob(
    state: CronJobState,
    type: ScheduleType,
  ): Promise<void> {
    try {
      await this.executeJob(state);
    } catch (err: any) {
      console.log(
        `  [cron] ✗ 任务 ${state.config.id} 执行回调异常: ${err?.message ?? err}`,
      );
    } finally {
      if (type === "once") {
        try {
          this.remove(state.config.id);
        } catch (err: any) {
          console.log(
            `  [cron] ✗ 移除一次性任务 ${state.config.id} 失败: ${err?.message ?? err}`,
          );
        }
      } else if (state.config.enabled && this.running) {
        this.scheduleJob(state);
      }
    }
  }

  private notifyUser(message: string): void {
    try {
      if (this.executor?.notify) {
        this.executor.notify(message);
      } else {
        console.log(message);
      }
    } catch (err: any) {
      console.log(`  [cron] 通知失败: ${err?.message ?? err}`);
    }
  }

  private async executeJob(state: CronJobState): Promise<string> {
    if (state.running) return "任务正在执行中";
    state.running = true;
    const startedAt = new Date().toISOString();
    let output = "";
    let status: RunLog["status"] = "success";
    let error: string | undefined;
    try {
      const configuredTimeout = state.config.timeout;
      const timeout =
        typeof configuredTimeout === "number" &&
        Number.isFinite(configuredTimeout) &&
        configuredTimeout > 0
          ? configuredTimeout
          : 60000;
      const controller = new AbortController();
      output = await this.runPayloadWithTimeout(
        state.config.payload,
        timeout,
        controller,
        state.config.createdByRole ?? "guest",
      );
      state.consecutiveFailures = 0;
    } catch (err: any) {
      status = err instanceof CronTimeoutError ? "timeout" : "error";
      error = err?.message ?? String(err);
      output = `执行失败: ${error}`;
      state.consecutiveFailures++;
      const maxRetries = state.config.maxRetries ?? 3;
      if (state.consecutiveFailures >= maxRetries) {
        state.config.enabled = false;
        console.log(
          `  [cron] ✗ ${state.config.id} 连续失败 ${maxRetries} 次，已自动禁用`,
        );
        try {
          this.persist();
        } catch (persistErr: any) {
          console.log(
            `  [cron] ✗ 持久化任务状态失败: ${persistErr?.message ?? persistErr}`,
          );
        }
      }
    } finally {
      state.running = false;
    }

    const log: RunLog = {
      jobId: state.config.id,
      startedAt,
      finishedAt: new Date().toISOString(),
      status,
      output: output.slice(0, 1000),
      error,
    };
    state.lastRun = log;
    try {
      this.store.appendLog(log);
    } catch (logErr: any) {
      console.log(
        `  [cron] ✗ 写入执行日志失败: ${logErr?.message ?? logErr}`,
      );
    }
    if (this.executor?.notify) {
      const icon = status === "success" ? "✓" : "✗";
      this.notifyUser(
        `[cron] ${icon} ${state.config.name}: ${output.slice(0, 200)}`,
      );
    }
    return output;
  }

  private async runPayloadWithTimeout(
    payload: JobPayload,
    timeout: number,
    controller: AbortController,
    role: CronTaskRole,
  ): Promise<string> {
    const timeoutError = new CronTimeoutError(timeout);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort(timeoutError);
        reject(timeoutError);
      }, timeout);
    });
    try {
      return await Promise.race([
        this.runPayload(payload, timeout, {
          signal: controller.signal,
          role,
        }),
        timeoutPromise,
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async runPayload(
    payload: JobPayload,
    timeout: number,
    options?: CronExecutionOptions,
  ): Promise<string> {
    if (!this.executor) return "[cron] 未设置执行器，无法运行任务";
    if (payload.type === "agent") {
      return this.executor.runAgentPrompt(payload.prompt, timeout, options);
    }
    if (payload.type === "handler") {
      if (payload.handler === "random-quote") {
        return QUOTES[Math.floor(Math.random() * QUOTES.length)];
      }
      return `[handler] ${payload.handler} — handler 类型需要通过插件注册`;
    }
    return "未知 payload 类型";
  }

  private persist(): void {
    const configs = Array.from(this.jobs.values())
      .filter((s) => s.config.source === "runtime")
      .map((s) => s.config);
    const existing = this.store.loadJobs().filter((j) => j.source === "config");
    this.store.saveJobs([...existing, ...configs]);
  }
}
