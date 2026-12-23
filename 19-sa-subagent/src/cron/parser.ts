import { Cron } from "croner";
import type { ScheduleType } from "./types.js";

export interface ParsedSchedule {
  type: ScheduleType;
  intervalMs?: number; // interval 类型：固定间隔毫秒数
  cronInstance?: Cron; // cron 类型：croner 实例，负责计算下次执行时间
  onceAt?: Date; // once 类型：一次性执行的目标时间
}

const INTERVAL_RE = /^every\s+(\d+)\s*(s|sec|m|min|h|hour)s?$/i;

export const MIN_SCHEDULE_INTERVAL_MS = 1000;
export const MAX_SCHEDULE_DELAY_MS = 2_147_483_647;

export function parseSchedule(expr: string): ParsedSchedule {
  const trimmed = expr.trim();
  if (!trimmed) throw new Error("调度表达式不能为空");

  // 固定间隔
  const intervalMatch = trimmed.match(INTERVAL_RE);
  if (intervalMatch) {
    const value = parseInt(intervalMatch[1], 10);
    const unit = intervalMatch[2].toLowerCase();
    const multiplier = unit.startsWith("h")
      ? 3600000
      : unit.startsWith("m")
        ? 60000
        : 1000;
    const intervalMs = value * multiplier;
    if (!Number.isSafeInteger(intervalMs) || intervalMs > MAX_SCHEDULE_DELAY_MS) {
      throw new Error(`调度间隔过大：最大支持 ${MAX_SCHEDULE_DELAY_MS}ms`);
    }
    if (intervalMs < MIN_SCHEDULE_INTERVAL_MS) {
      throw new Error(`调度间隔过小：最小支持 ${MIN_SCHEDULE_INTERVAL_MS}ms（1 秒）`);
    }
    return { type: "interval", intervalMs };
  }

  // ISO 时间戳
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    const date = new Date(trimmed);
    if (Number.isNaN(date.getTime())) {
      throw new Error(`无效的时间表达式: ${expr}`);
    }
    return { type: "once", onceAt: date };
  }

  // Cron 表达式
  const fields = trimmed.split(/\s+/);
  if (fields.length < 5 || fields.length > 6) {
    throw new Error(
      `无法识别的调度表达式 "${expr}"（支持 cron 表达式、every 间隔、ISO 时间戳）`,
    );
  }
  let cronInstance: Cron;
  try {
    cronInstance = new Cron(trimmed);
  } catch (err: any) {
    throw new Error(`无效的 cron 表达式 "${expr}": ${err?.message ?? err}`);
  }
  const nextDelay = cronInstance.msToNext();
  if (nextDelay === null) {
    throw new Error(`cron 表达式 "${expr}" 没有下一次触发时间`);
  }
  if (nextDelay < MIN_SCHEDULE_INTERVAL_MS) {
    throw new Error(`cron 触发间隔过小：最小支持 ${MIN_SCHEDULE_INTERVAL_MS}ms（1 秒）`);
  }
  if (nextDelay > MAX_SCHEDULE_DELAY_MS) {
    throw new Error(`cron 下一次触发时间超过最大定时器延迟（${MAX_SCHEDULE_DELAY_MS}ms）`);
  }
  return { type: "cron", cronInstance };
}

export function getNextCronTime(cron: Cron): number {
  return cron.msToNext() ?? 60000;
}
