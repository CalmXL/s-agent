import fs from "node:fs";
import path from "node:path";
import type { CronJobConfig, RunLog } from "./types.js";

const CRON_DIR = ".cron";
const JOBS_FILE = "jobs.json";
const LOGS_FILE = "logs.jsonl";

export class CronStore {
  constructor(private baseDir: string = ".") {}

  private get cronDir() {
    return path.join(this.baseDir, CRON_DIR);
  }
  private get jobsPath() {
    return path.join(this.cronDir, JOBS_FILE);
  }
  private get logsPath() {
    return path.join(this.cronDir, LOGS_FILE);
  }

  init(): void {
    if (!fs.existsSync(this.cronDir)) {
      fs.mkdirSync(this.cronDir, { recursive: true });
    }
  }

  loadJobs(): CronJobConfig[] {
    if (!fs.existsSync(this.jobsPath)) return [];
    try {
      const data = JSON.parse(fs.readFileSync(this.jobsPath, "utf-8"));
      return data.jobs || [];
    } catch {
      return [];
    }
  }

  saveJobs(jobs: CronJobConfig[]): void {
    this.init();
    fs.writeFileSync(this.jobsPath, JSON.stringify({ jobs }, null, 2));
  }

  appendLog(log: RunLog): void {
    this.init();
    fs.appendFileSync(this.logsPath, JSON.stringify(log) + "\n");
  }

  getRecentLogs(jobId?: string, limit = 10): RunLog[] {
    if (!fs.existsSync(this.logsPath)) return [];
    const lines = fs
      .readFileSync(this.logsPath, "utf-8")
      .split("\n")
      .filter(Boolean);

    let logs: RunLog[] = lines
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean) as RunLog[];

    if (jobId) logs = logs.filter((l) => l.jobId === jobId);
    return logs.slice(-limit);
  }
}
