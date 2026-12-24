import type { PluginDefinition, PluginApi } from "./type.js";

const POSTGREST_OP_RE =
  /^(eq|neq|gt|gte|lt|lte|like|ilike|match|imatch|in|is|fts|plfts|phfts|wfts|cs|cd|ov|sl|sr|nxr|nxl|adj|not)\./;

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseTotalFromRange(range: string | null, fallback: number): number {
  if (!range) return fallback;
  const totalPart = range.split("/")[1];
  const parsed = totalPart ? Number(totalPart) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : fallback;
}

export const supabasePlugin: PluginDefinition = {
  name: "supabase",
  version: "1.0.0",
  description: "提供 Supabase 数据库操作能力（query / insert / list_tables）",
  config: {
    supabaseUrl: "${SUPABASE_URL}",
    supabaseKey: "${SUPABASE_KEY}",
  },

  activate(api: PluginApi) {
    const config = api.getConfig();
    const rawUrl = (config.supabaseUrl as string) || "";
    const key = (config.supabaseKey as string) || "";
    const baseUrl = rawUrl.replace(/\/+$/, "");
    const useMock = !baseUrl || !key;

    if (useMock) {
      api.log("未配置 SUPABASE_URL / SUPABASE_KEY，使用 Mock 模式");
    }

    async function restRequest(path: string, init: RequestInit = {}) {
      const res = await fetch(`${baseUrl}${path}`, {
        ...init,
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
          ...init.headers,
        },
        signal: AbortSignal.timeout(10000),
      });

      const text = await res.text();
      let data: any = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = text;
        }
      }

      if (!res.ok) {
        const detail =
          (data && typeof data === "object" && (data.message || data.error)) ||
          text ||
          res.statusText;
        throw new Error(`HTTP ${res.status}: ${detail}`);
      }

      return { data, headers: res.headers };
    }

    api.registerTools([
      {
        name: "list_tables",
        description: "列出数据库中所有表",
        parameters: { type: "object", properties: {}, required: [] },
        isConcurrencySafe: true,
        isReadOnly: true,
        execute: async () => {
          if (useMock) {
            return JSON.stringify({
              tables: ["users", "posts", "comments", "sessions"],
              note: "Mock 模式 — 配置 SUPABASE_URL 和 SUPABASE_KEY 连接真实数据库",
            });
          }
          try {
            const { data } = await restRequest("/rest/v1/", {
              headers: { Accept: "application/openapi+json" },
            });
            const paths = Object.keys(data?.paths ?? {});
            const tables = paths
              .filter((p) => p.startsWith("/") && p !== "/" && !p.startsWith("/rpc/"))
              .map((p) => p.slice(1))
              .sort();
            return JSON.stringify({ tables, total: tables.length });
          } catch (err) {
            return JSON.stringify({ error: `查询表列表失败: ${formatError(err)}` });
          }
        },
      },
      {
        name: "query",
        description: "查询指定表的数据，支持 select / where / limit",
        parameters: {
          type: "object",
          properties: {
            table: { type: "string", description: "表名" },
            select: { type: "string", description: "查询字段，默认 *" },
            where: {
              type: "string",
              description: "过滤条件，如 status=active",
            },
            limit: { type: "number", description: "返回条数限制，默认 10" },
          },
          required: ["table"],
        },
        isConcurrencySafe: true,
        isReadOnly: true,
        execute: async (input: {
          table: string;
          select?: string;
          where?: string;
          limit?: number;
        }) => {
          const { table, select = "*", where, limit = 10 } = input;
          if (useMock) {
            const mockData: Record<string, any[]> = {
              users: [
                {
                  id: 1,
                  name: "张三",
                  email: "zhang@example.com",
                  role: "admin",
                },
                { id: 2, name: "李四", email: "li@example.com", role: "user" },
                {
                  id: 3,
                  name: "王五",
                  email: "wang@example.com",
                  role: "user",
                },
              ],
              posts: [
                {
                  id: 1,
                  title: "Agent 开发入门",
                  author_id: 1,
                  status: "published",
                },
                {
                  id: 2,
                  title: "Plugin 架构设计",
                  author_id: 1,
                  status: "draft",
                },
              ],
            };
            const rows = mockData[table] || [];
            let filtered = rows;
            if (where) {
              const [field, value] = where.split("=");
              filtered = rows.filter((r) => String(r[field]) === value);
            }
            return JSON.stringify({
              table,
              rows: filtered.slice(0, limit),
              total: filtered.length,
            });
          }
          try {
            const params = new URLSearchParams();
            params.set("select", select);
            params.set("limit", String(limit));
            if (where) {
              for (const part of where.split(/\s+and\s+|,/i)) {
                const trimmed = part.trim();
                const eqIdx = trimmed.indexOf("=");
                if (eqIdx === -1) continue;
                const field = trimmed.slice(0, eqIdx).trim();
                const rawVal = trimmed
                  .slice(eqIdx + 1)
                  .trim()
                  .replace(/^['"]|['"]$/g, "");
                if (!field) continue;
                params.append(
                  field,
                  POSTGREST_OP_RE.test(rawVal) ? rawVal : `eq.${rawVal}`,
                );
              }
            }
            const { data, headers } = await restRequest(
              `/rest/v1/${encodeURIComponent(table)}?${params.toString()}`,
              { headers: { Prefer: "count=exact" } },
            );
            const rows = Array.isArray(data) ? data : [];
            return JSON.stringify({
              table,
              rows,
              total: parseTotalFromRange(headers.get("content-range"), rows.length),
            });
          } catch (err) {
            return JSON.stringify({ error: `查询表 ${table} 失败: ${formatError(err)}` });
          }
        },
      },
      {
        name: "insert",
        description: "向指定表插入一条记录",
        parameters: {
          type: "object",
          properties: {
            table: { type: "string", description: "表名" },
            data: { type: "object", description: "要插入的数据" },
          },
          required: ["table", "data"],
        },
        isConcurrencySafe: false,
        isReadOnly: false,
        execute: async (input: {
          table: string;
          data: Record<string, unknown>;
        }) => {
          const { table, data } = input;
          if (useMock) {
            return JSON.stringify({
              success: true,
              table,
              inserted: { id: Math.floor(Math.random() * 1000), ...data },
              note: "Mock 模式",
            });
          }
          try {
            const { data: inserted } = await restRequest(
              `/rest/v1/${encodeURIComponent(table)}`,
              {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  Prefer: "return=representation",
                },
                body: JSON.stringify(data),
              },
            );
            return JSON.stringify({
              success: true,
              table,
              inserted: Array.isArray(inserted) ? (inserted[0] ?? inserted) : inserted,
            });
          } catch (err) {
            return JSON.stringify({ error: `插入表 ${table} 失败: ${formatError(err)}` });
          }
        },
      },
    ]);

    api.log(`已注册 3 个工具（list_tables / query / insert）`);
  },

  destroy() {
    console.log("  [plugin:supabase] 连接已释放");
  },
};
