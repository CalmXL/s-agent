import type { CommandHandler } from "./index.js";
import type { CronService } from "../cron/service.js";

export function createCronCommands(cronService: CronService): CommandHandler[] {
  const handler: CommandHandler = (cmd) => {
    if (!cmd.startsWith("/cron")) return false;
    const sub = cmd.slice(5).trim();

    if (!sub || sub === "list") {
      const jobs = cronService.list();
      if (jobs.length === 0) {
        console.log("  暂无定时任务");
      } else {
        console.log(`  定时任务 (${jobs.length}):`);
        for (const j of jobs) {
          const pending = j.config.requiresApproval && j.status === "disabled";
          const icon = j.status === "running" ? "⟳" : j.status === "scheduled" ? "◉" : j.status === "disabled" ? "○" : "·";
          const status = pending ? "disabled, 待用户确认" : j.status;
          console.log(`    ${icon} ${j.config.id} — ${j.config.name} [${j.config.schedule}] (${status})`);
        }
      }
      return true;
    }

    if (sub === "stopAll" || sub === "stopall") {
      const count = cronService.stopAll();
      console.log(
        count > 0
          ? `  ✓ 已停止全部定时任务（${count} 个）`
          : "  当前没有运行中的定时任务",
      );
      return true;
    }

    if (sub === "logs") {
      const logs = cronService.getRecentLogs(undefined, 10);
      if (logs.length === 0) {
        console.log("  暂无执行记录");
      } else {
        console.log("  最近执行记录:");
        for (const l of logs) {
          const icon = l.status === "success" ? "✓" : "✗";
          console.log(`    ${icon} ${l.jobId} @ ${l.startedAt} — ${l.output?.slice(0, 80) || l.error || ""}`);
        }
      }
      return true;
    }

    const [action, id] = sub.split(/\s+/);
    if (action === "enable" || action === "disable") {
      if (!id) {
        console.log(`  用法: /cron ${action} <id>`);
        return true;
      }
      const ok =
        action === "enable"
          ? cronService.enable(id, { approve: true })
          : cronService.disable(id);
      console.log(
        ok
          ? `  ✓ 任务 ${id} 已${action === "enable" ? "启用" : "禁用"}`
          : `  ✗ 任务 ${id} 不存在`,
      );
      return true;
    }

    console.log("  用法: /cron [list|logs|enable <id>|disable <id>|stopAll]");
    return true;
  };
  return [handler];
}
