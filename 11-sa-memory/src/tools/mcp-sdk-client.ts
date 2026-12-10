import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';

interface MCPTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/**
 * 基于官方 @modelcontextprotocol/sdk 的 MCP 客户端
 *
 * 与手写的 MCPClient 暴露相同的接口（connect / listTools / callTool / close），
 * 因此可以直接交给 ToolRegistry.registerMCPServer 使用。
 *
 * 官方 SDK 帮我们处理了：子进程管理、JSON-RPC 编解码、id 匹配、
 * initialize 握手、notifications/initialized、超时等协议细节。
 */
export class SDKMCPClient {
  private client: Client;
  private transport: StdioClientTransport | null = null;

  constructor(
    private command: string,
    private args: string[],
    private env?: Record<string, string>,
  ) {
    this.client = new Client({ name: 's-agent', version: '0.5.0' });
  }

  async connect(): Promise<void> {
    this.transport = new StdioClientTransport({
      command: this.command,
      args: this.args,
      // SDK 默认只继承少量安全的环境变量（PATH 等），这里再合并自定义变量
      env: { ...getDefaultEnvironment(), ...this.env },
      // 收集 stderr，避免 Server 的日志直接刷到终端
      stderr: 'pipe',
    });

    let stderrOutput = '';
    this.transport.stderr?.on('data', (chunk: Buffer) => {
      stderrOutput = (stderrOutput + chunk.toString()).slice(-2000);
    });

    try {
      // connect 内部会：启动子进程 -> initialize -> notifications/initialized
      await this.client.connect(this.transport, { timeout: 60000 });
    } catch (err) {
      await this.close();
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(stderrOutput.trim() ? `${msg} (${stderrOutput.trim()})` : msg);
    }
  }

  async listTools(): Promise<MCPTool[]> {
    const { tools } = await this.client.listTools();
    return tools.map((t) => ({
      name: t.name,
      description: t.description ?? '',
      inputSchema: t.inputSchema as Record<string, unknown>,
    }));
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    const result = await this.client.callTool({ name, arguments: args });
    const content = (result.content ?? []) as Array<{ type: string; text?: string }>;
    const texts = content.filter((c) => c.type === 'text' && c.text).map((c) => c.text!);
    const text = texts.join('\n') || '(无返回内容)';
    return result.isError ? `[MCP 工具执行出错] ${text}` : text;
  }

  async close(): Promise<void> {
    // client.close() 会关闭 transport 并结束子进程
    await this.client.close().catch(() => {});
    this.transport = null;
  }
}
