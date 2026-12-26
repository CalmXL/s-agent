import fs from "node:fs";
import path from "node:path";

export type SkillSource = "global" | "project";

export interface SkillDirSpec {
  dir: string;
  source: SkillSource;
}

export interface SkillDefinition {
  name: string;
  description: string;
  whenToUse?: string;
  content: string;
  dirPath: string;
  source?: SkillSource;
}

const SKILLS_DIR = ".skills";
const SKILL_FILE = "SKILL.md";

export class SkillLoader {
  private readonly dirSpecs: SkillDirSpec[];
  private skills = new Map<string, SkillDefinition>();

  /**
   * 兼容两种构造方式：
   * - 传入单个 baseDir 字符串：扫描 `<baseDir>/.skills`
   * - 传入 SkillDirSpec[] 数组：按顺序扫描多个目录，后加载的覆盖先加载的（如项目级覆盖全局级）
   */
  constructor(target: string | SkillDirSpec[] = ".") {
    if (typeof target === "string") {
      this.dirSpecs = [
        { dir: path.join(target, SKILLS_DIR), source: "project" },
      ];
    } else {
      this.dirSpecs = target;
    }
  }

  load(): SkillDefinition[] {
    this.skills.clear();

    for (const spec of this.dirSpecs) {
      if (!fs.existsSync(spec.dir)) continue;

      const entries = fs.readdirSync(spec.dir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const skillFile = path.join(spec.dir, entry.name, SKILL_FILE);
        if (!fs.existsSync(skillFile)) continue;

        const raw = fs.readFileSync(skillFile, "utf-8");
        const parsed = this.parseFrontmatter(raw);
        if (!parsed) continue;

        const skill: SkillDefinition = {
          name: entry.name,
          description: parsed.description,
          whenToUse: parsed.whenToUse,
          content: parsed.content,
          dirPath: path.join(spec.dir, entry.name),
          source: spec.source,
        };
        this.skills.set(skill.name, skill);
      }
    }

    return this.list();
  }

  list(): SkillDefinition[] {
    return Array.from(this.skills.values());
  }

  get(name: string): SkillDefinition | undefined {
    return this.skills.get(name);
  }

  buildPromptSection(): string | null {
    const skills = this.list();
    if (skills.length === 0) return null;

    const lines: string[] = [
      "可用的 Skills（当用户需求匹配适用场景时，调用 `load_skill` 工具加载完整指令；用户也可以直接输入 `/<name>` 触发）：",
    ];
    for (const s of skills) {
      const hint = s.whenToUse ? ` (适用场景: ${s.whenToUse})` : "";
      const tag = s.source ? ` [${s.source}]` : "";
      lines.push(`  - ${s.name}${tag} — ${s.description}${hint}`);
    }

    return lines.join("\n");
  }

  private parseFrontmatter(
    raw: string,
  ): { description: string; whenToUse?: string; content: string } | null {
    const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n([\s\S]*))?$/);
    if (!match) return { description: "", content: normalized };

    const meta: Record<string, string> = {};
    for (const line of match[1].split("\n")) {
      const idx = line.indexOf(":");
      if (idx > 0) {
        const key = line.slice(0, idx).trim();
        let value = line.slice(idx + 1).trim();
        if (
          (value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'"))
        ) {
          value = value.slice(1, -1);
        }
        meta[key] = value;
      }
    }

    return {
      description: meta.description || "",
      whenToUse: meta.when_to_use || undefined,
      content: (match[2] ?? "").trim(),
    };
  }
}
