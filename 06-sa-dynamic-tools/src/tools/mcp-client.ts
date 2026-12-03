/**
 * 手写的 MCP（Model Context Protocol）客户端
 *
 * 传输方式：stdio —— 把 MCP Server 作为子进程启动，通过其 stdin / stdout 通信
 * 消息格式：JSON-RPC 2.0，每条消息占一行（以 "\n" 分隔）
 *
 * 典型流程：
 *   connect()   -> spawn 子进程 -> initialize 握手 -> 发送 notifications/initialized
 *   listTools() -> tools/list
 *   callTool()  -> tools/call
 *   close()     -> 关闭 readline 并 kill 子进程
 *
 * 另提供 MockMCPClient，在无 Token / 无法启动子进程时作为降级方案。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface, type Interface } from "node:readline";

/** tools/list 返回的单个工具描述 */
interface MCPTool {
  /** 工具名（Server 内唯一） */
  name: string;
  /** 工具说明，会提供给 LLM 用于选择工具 */
  description: string;
  /** 参数的 JSON Schema */
  inputSchema: Record<string, unknown>;
}

/** tools/call 的返回结果 */
interface MCPCallResult {
  /** 内容块数组，目前只处理 type === "text" 的块 */
  content: Array<{ type: string; text?: string }>;
  /** 为 true 表示工具执行出错（当前实现未使用该字段） */
  isError?: boolean;
}

export class MCPClient {
  /** MCP Server 子进程 */
  private process: ChildProcess | null = null;
  /** 按行读取子进程 stdout 的 readline 接口 */
  private rl: Interface | null = null;
  /** JSON-RPC 请求 id，自增，用于匹配请求与响应 */
  private requestId = 0;
  /**
   * 在途请求表：id -> Promise 的 resolve / reject
   * 收到响应、超时或进程异常时从表中移除
   */
  private pending = new Map<
    number,
    {
      resolve: (v: any) => void;
      reject: (e: Error) => void;
    }
  >();
  /** 从启动参数推导出的 Server 名称（当前仅保存，未被使用） */
  private serverName: string;
  /** 进程启动失败或意外退出时记录的错误；存在时后续请求直接失败 */
  private startError: Error | null = null;
  /** 是否已主动关闭；用于区分"主动 kill"与"意外退出" */
  private closed = false;
  /** 子进程 stderr 输出缓存（最多保留最后 2000 字符），用于拼接错误详情 */
  private stderrOutput = "";

  /**
   * @param command 启动 MCP Server 的命令，如 "pnpm" / "npx"
   * @param args    命令参数，最后一个通常是 Server 包名或可执行名
   * @param env     额外环境变量（如 GITHUB_PERSONAL_ACCESS_TOKEN），会合并到当前进程环境
   */
  constructor(
    private command: string,
    private args: string[],
    private env?: Record<string, string>,
  ) {
    // 取最后一个参数并去掉 "@scope/" 前缀作为名称，例如 "@org/server-x" -> "server-x"
    this.serverName =
      args[args.length - 1]?.replace(/^@.*\//, "") || "mcp-server";
  }

  /** 以同一个错误拒绝所有在途请求，并清空 pending 表 */
  private rejectAllPending(err: Error): void {
    for (const [, p] of this.pending) {
      p.reject(err);
    }
    this.pending.clear();
  }

  /**
   * 启动子进程并完成 MCP 握手。
   * 失败时会先 close() 清理子进程，再把错误抛给调用方。
   */
  async connect(): Promise<void> {
    // 重置状态，允许 close() 之后再次 connect()
    this.closed = false;
    this.startError = null;
    this.stderrOutput = "";

    // 1. 启动子进程，三条 stdio 全部使用管道
    this.process = spawn(this.command, this.args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...this.env },
      // Windows 下 pnpm / npx 是 .cmd 脚本，需要通过 shell 才能启动
      shell: process.platform === "win32",
    });

    // 2. 进程无法启动（如命令不存在）：记录错误并让所有在途请求失败
    this.process.on("error", (err) => {
      console.error(`  [MCP] 进程启动失败: ${err.message}`);
      const error = new Error(`MCP 进程启动失败: ${err.message}`);
      this.startError = error;
      this.rejectAllPending(error);
    });

    // 3. 进程退出：主动 close() 引起的退出忽略；否则视为意外退出
    this.process.on("exit", (code, signal) => {
      if (this.closed) return;
      const detail = this.stderrOutput.trim();
      const reason = signal ? `signal ${signal}` : `code ${code}`;
      const msg = detail
        ? `MCP 进程意外退出 (${reason}): ${detail}`
        : `MCP 进程意外退出 (${reason})`;
      const error = new Error(msg);
      // 保留第一个错误（如果 error 事件已先触发，则不覆盖）
      this.startError = this.startError ?? error;
      this.rejectAllPending(error);
    });

    // 4. 收集 stderr，仅保留最后 2000 字符，防止内存无限增长
    this.process.stderr?.on("data", (chunk: Buffer) => {
      this.stderrOutput += chunk.toString();
      if (this.stderrOutput.length > 2000) {
        this.stderrOutput = this.stderrOutput.slice(-2000);
      }
    });

    // 5. 按行读取 stdout，每行是一条 JSON-RPC 消息
    this.rl = createInterface({ input: this.process.stdout! });
    this.rl.on("line", (line) => {
      try {
        const msg = JSON.parse(line);
        // 只处理带 id 且能在 pending 中找到的响应；
        // Server 主动发来的通知 / 请求，以及已超时的迟到响应都会被忽略
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          if (msg.error) {
            // JSON-RPC 错误响应
            p.reject(
              new Error(`MCP error ${msg.error.code}: ${msg.error.message}`),
            );
          } else {
            p.resolve(msg.result);
          }
        }
      } catch {
        /* ignore non-JSON lines */
      }
    });

    // 6. MCP 握手
    try {
      // 6.1 initialize：声明协议版本与客户端信息
      //     超时设为 60s，因为 pnpm dlx 首次运行需要下载依赖包
      await this.send(
        "initialize",
        {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "s-agent", version: "0.5.0" },
        },
        60000,
      );

      // 6.2 发送 initialized 通知（没有 id，Server 不会回复），握手完成
      this.process.stdin!.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized",
        }) + "\n",
      );
    } catch (err) {
      // 握手失败：清理子进程后向上抛出，由调用方决定是否降级到 Mock
      await this.close();
      throw err;
    }
  }

  /**
   * 发送一条 JSON-RPC 请求并等待对应 id 的响应。
   *
   * @param method    方法名，如 "tools/list"
   * @param params    请求参数
   * @param timeoutMs 超时时间，默认 15s；超时会附带 stderr 内容便于排查
   */
  private send(method: string, params?: any, timeoutMs = 15000): Promise<any> {
    // 进程已出错时不再写入，直接失败
    if (this.startError) {
      return Promise.reject(this.startError);
    }

    return new Promise((resolve, reject) => {
      const id = ++this.requestId;

      // 超时：从 pending 中移除，之后即使响应到达也会被忽略
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        const detail = this.stderrOutput.trim();
        const msg = detail
          ? `MCP request timeout: ${method} (${detail})`
          : `MCP request timeout: ${method}`;
        reject(new Error(msg));
      }, timeoutMs);

      // 登记请求；包装 resolve / reject，确保无论哪种结局都清除计时器
      this.pending.set(id, {
        resolve: (v: any) => {
          clearTimeout(timeout);
          resolve(v);
        },
        reject: (e: Error) => {
          clearTimeout(timeout);
          reject(e);
        },
      });

      // 序列化为单行 JSON 并以换行结尾写入 stdin
      const msg = JSON.stringify({ jsonrpc: "2.0", id, method, params });
      this.process!.stdin!.write(msg + "\n");
    });
  }

  /** 获取 Server 提供的工具列表（未处理分页 nextCursor） */
  async listTools(): Promise<MCPTool[]> {
    const result = await this.send("tools/list", {});
    return result.tools || [];
  }

  /**
   * 调用指定工具，并把返回的所有文本块用换行拼接成一个字符串。
   *
   * @param name 工具名（Server 端的原始名称，不带 mcp__xxx__ 前缀）
   * @param args 工具参数，需符合该工具的 inputSchema
   * @returns 文本结果；没有文本内容时返回 "(无返回内容)"
   */
  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    const result: MCPCallResult = await this.send("tools/call", {
      name,
      arguments: args,
    });
    // 只保留非空的 text 块，忽略图片 / 资源等其他类型
    const texts = (result.content || [])
      .filter((c) => c.type === "text" && c.text)
      .map((c) => c.text!);
    return texts.join("\n") || "(无返回内容)";
  }

  /**
   * 关闭客户端：标记为已关闭（使 exit 事件不再被当作异常），
   * 关闭 readline 并结束子进程。
   * 注意：不会拒绝在途请求，也不等待进程真正退出。
   */
  async close(): Promise<void> {
    this.closed = true;
    if (this.rl) this.rl.close();
    if (this.process) this.process.kill();
  }
}

/**
 * Mock 版 MCP 客户端
 *
 * 与 MCPClient 暴露相同的接口（connect / listTools / callTool / close），
 * 在未配置 GitHub Token 或真实连接失败时使用，返回固定的模拟数据，
 * 便于在离线环境下演示 MCP 工具接入流程。
 */
export class MockMCPClient {
  /** 无需建立连接 */
  async connect(): Promise<void> {}

  /** 返回 3 个模拟的 GitHub 工具定义 */
  async listTools(): Promise<MCPTool[]> {
    return [
      {
        name: "list_issues",
        description: "列出 GitHub 仓库的 Issues",
        inputSchema: {
          type: "object",
          properties: {
            owner: { type: "string", description: "仓库所有者" },
            repo: { type: "string", description: "仓库名称" },
          },
          required: ["owner", "repo"],
        },
      },
      {
        name: "search_repositories",
        description: "搜索 GitHub 仓库",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "搜索关键词" },
          },
          required: ["query"],
        },
      },
      {
        name: "get_file_contents",
        description: "获取仓库中文件的内容",
        inputSchema: {
          type: "object",
          properties: {
            owner: { type: "string", description: "仓库所有者" },
            repo: { type: "string", description: "仓库名称" },
            path: { type: "string", description: "文件路径" },
          },
          required: ["owner", "repo", "path"],
        },
      },
    ];
  }

  /** 按工具名返回固定的模拟结果 */
  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    switch (name) {
      // 模拟 Issue 列表
      case "list_issues":
        return JSON.stringify(
          [
            {
              number: 42,
              title: "支持 MCP 协议接入",
              state: "open",
              labels: ["enhancement"],
            },
            {
              number: 41,
              title: "循环检测阈值可配置化",
              state: "open",
              labels: ["feature"],
            },
            {
              number: 39,
              title: "Token 预算用完后的优雅降级",
              state: "closed",
              labels: ["bug"],
            },
          ],
          null,
          2,
        );
      // 模拟仓库搜索结果（忽略 query 参数）
      case "search_repositories":
        return JSON.stringify(
          [
            {
              full_name: "anthropics/anthropic-sdk-python",
              stars: 2800,
              description: "Anthropic Python SDK",
            },
            {
              full_name: "vercel/ai",
              stars: 12000,
              description: "AI SDK for TypeScript",
            },
            {
              full_name: "modelcontextprotocol/servers",
              stars: 5600,
              description: "MCP Servers",
            },
          ],
          null,
          2,
        );
      // 模拟文件内容，回显请求的路径
      case "get_file_contents":
        return `# README\n\nThis is a mock file content for ${args.owner}/${args.repo}/${args.path}`;
      default:
        return `未知工具: ${name}`;
    }
  }

  /** 无资源需要释放 */
  async close(): Promise<void> {}
}
