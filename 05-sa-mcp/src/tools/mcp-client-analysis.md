# MCPClient 连接分析

> 分析对象：[mcp-client.ts](./mcp-client.ts) 中的 `MCPClient`（手写实现，非官方 SDK）
> 相关调用方：[index.ts](../index.ts)（`connectMCP`）、[tool-registry.ts](../tool-registry.ts)（`registerMCPServer` / `closeAllMCP`）

---

## 1. 总体架构

`MCPClient` 用 **stdio 传输 + JSON-RPC 2.0（按行分隔）** 和一个本地子进程形式的 MCP Server 通信。
Agent 侧通过 `ToolRegistry` 把远程工具包装成本地工具 `mcp__<server>__<tool>`，模型调用时再转发给 MCP Server。

```mermaid
flowchart TB
    LLM["Agent Loop / LLM"]
    REG["ToolRegistry: mcp__github__*"]

    subgraph CLIENT["MCPClient"]
        direction TB
        SEND["send: 分配 id, 启动超时"]
        PEND["pending Map: id 对应 resolve/reject"]
        RL["readline: 逐行 JSON.parse"]
        ERRBUF["stderrOutput: 保留最后 2000 字符"]
    end

    subgraph CHILD["子进程 spawn"]
        direction TB
        SRV["MCP Server: mcp-server-github"]
    end

    GH["GitHub API"]

    LLM -->|"1 tool_call"| REG
    REG -->|"2 callTool"| SEND
    SEND -->|"3 登记 id"| PEND
    SEND -->|"4 stdin 写请求"| SRV
    SRV -->|"5 HTTPS"| GH
    GH -->|"6 返回数据"| SRV
    SRV -->|"7 stdout 写响应"| RL
    RL -->|"8 按 id 匹配"| PEND
    PEND -->|"9 resolve 或 reject"| REG
    SRV -.->|"stderr 日志"| ERRBUF
```

**图中编号说明**

| 步骤 | 说明 |
|------|------|
| 1–2 | 模型发起工具调用，`ToolRegistry` 去掉 `mcp__github__` 前缀后调用 `callTool(name, args)` |
| 3 | `send()` 自增 `requestId`，把 resolve/reject 存入 `pending`，同时启动超时计时器 |
| 4 | 把 `{"jsonrpc":"2.0","id","method","params"}` 序列化后加换行写入子进程 stdin |
| 5–6 | MCP Server 携带 `GITHUB_PERSONAL_ACCESS_TOKEN` 访问 GitHub API |
| 7–8 | Server 把响应按行写到 stdout，`readline` 解析后按 `id` 找到对应的 pending 项 |
| 9 | 根据有无 `error` 字段决定 resolve 或 reject，并清除超时计时器 |
| 虚线 | stderr 只做缓存，在超时或进程异常退出时拼进错误信息 |

### 三条管道的职责

| 管道 | 方向 | 用途 |
|------|------|------|
| `stdin` | Client → Server | 写入 JSON-RPC 请求 / 通知，每条一行 |
| `stdout` | Server → Client | 读取 JSON-RPC 响应，`readline` 逐行解析，非 JSON 行直接忽略 |
| `stderr` | Server → Client | 只缓存（最多 2000 字符），用于在超时 / 异常退出时拼接错误详情 |

---

## 2. 连接生命周期（时序图）

```mermaid
sequenceDiagram
    autonumber
    participant IDX as index.ts connectMCP
    participant REG as ToolRegistry
    participant C as MCPClient
    participant P as 子进程 (MCP Server)

    IDX->>C: new MCPClient("pnpm", [..., "mcp-server-github"], {GITHUB_TOKEN})
    IDX->>REG: registerMCPServer("github", client)
    REG->>C: connect()
    C->>P: spawn(command, args, stdio=pipe, shell=win32)
    Note over C,P: 绑定 error / exit / stderr / stdout(readline) 监听

    rect rgb(235, 245, 255)
    Note over C,P: 握手阶段 (initialize 超时 60s)
    C->>P: {"id":1,"method":"initialize","params":{protocolVersion:"2024-11-05",clientInfo:{s-agent,0.5.0}}}
    P-->>C: {"id":1,"result":{serverInfo, capabilities}}
    C->>P: {"method":"notifications/initialized"}（通知，无 id，不等响应）
    end

    REG->>C: listTools()
    C->>P: {"id":2,"method":"tools/list"}
    P-->>C: {"id":2,"result":{"tools":[...]}}
    C-->>REG: MCPTool[]
    Note over REG: 逐个注册为 mcp__github__<tool>

    loop Agent 运行期间
        REG->>C: callTool(name, args)
        C->>P: {"id":n,"method":"tools/call","params":{name, arguments}}
        P-->>C: {"id":n,"result":{"content":[{type:"text",text}]}}
        C-->>REG: 合并所有 text 内容（为空则 "(无返回内容)"）
    end

    IDX->>REG: closeAllMCP()
    REG->>C: close()
    C->>C: closed = true, rl.close()
    C->>P: process.kill()
```

---

## 3. 请求 / 响应匹配机制

```mermaid
flowchart TD
    A["send(method, params, timeoutMs=15000)"] --> B{"startError 已存在?"}
    B -- 是 --> B1["立即 reject(startError)"]
    B -- 否 --> C["id = ++requestId"]
    C --> D["setTimeout(timeoutMs)"]
    C --> E["pending.set(id, {resolve, reject})"]
    E --> F["stdin.write(JSON + newline)"]

    G["stdout 新行"] --> H{"JSON.parse 成功?"}
    H -- 否 --> H1["忽略"]
    H -- 是 --> I{"msg.id 在 pending 中?"}
    I -- 否 --> I1["丢弃（通知 / 迟到响应）"]
    I -- 是 --> J["pending.delete(id)"]
    J --> K{"msg.error?"}
    K -- 是 --> K1["reject: MCP error code: message"]
    K -- 否 --> K2["resolve(msg.result)"]
    K1 --> L["clearTimeout"]
    K2 --> L

    D -- 超时触发 --> T["pending.delete(id)<br/>reject: MCP request timeout + stderr 详情"]
```

关键点：
- **自增 id + `pending` Map** 实现多请求并发复用同一条 stdio 管道（`isConcurrencySafe: true` 的基础）。
- resolve / reject 被包装过，任何一种结局都会 `clearTimeout`，避免计时器泄漏。
- 超时值：`initialize` 为 **60s**（考虑到 `pnpm dlx` 首次需下载包），其余请求默认 **15s**。

---

## 4. 状态与错误处理

```mermaid
stateDiagram-v2
    [*] --> Idle: new MCPClient()
    Idle --> Spawning: connect()
    Spawning --> Handshaking: spawn 成功
    Spawning --> Failed: error 事件（如命令不存在）
    Handshaking --> Ready: initialize 成功 + 发送 initialized
    Handshaking --> Closed: initialize 失败/超时 -> close() 后抛出
    Ready --> Ready: listTools / callTool
    Ready --> Failed: exit 事件（意外退出）
    Ready --> Closed: close()
    Failed --> Closed: close()
    Closed --> Spawning: 再次 connect()（状态被重置）
    Closed --> [*]
```

| 事件 | 处理 |
|------|------|
| `process.on("error")` | 记录 `startError`，`rejectAllPending` 让所有在途请求立即失败 |
| `process.on("exit")` | 若非主动 `close()`：拼接 `code/signal + stderr` 生成错误，写入 `startError`（保留首个错误），并拒绝所有在途请求 |
| 后续 `send()` | 只要 `startError` 存在就直接 reject，避免向已死进程写数据 |
| `connect()` 握手失败 | 先 `close()` 清理子进程，再向上抛出；`index.ts` 捕获后**降级为 `MockMCPClient`** |

---

## 5. 与上层的集成（降级链）

```mermaid
flowchart TD
    S["connectMCP()"] --> T{"有 GITHUB_TOKEN 且可 spawn?"}
    T -- 是 --> R["new MCPClient(pnpm dlx mcp-server-github)"]
    R --> RR["registry.registerMCPServer('github', client)"]
    RR -- 成功 --> OK["注册真实 MCP 工具"]
    RR -- 抛错 --> M
    T -- 否 --> M["new MockMCPClient()<br/>list_issues / search_repositories / get_file_contents"]
    M --> OK2["注册 Mock MCP 工具"]

    S2["MCP_CLIENT=sdk"] --> SDK["SDKMCPClient（官方 SDK）<br/>同样接口: connect/listTools/callTool/close"]
```

`MCPClient`、`MockMCPClient`、`SDKMCPClient` 三者暴露相同的鸭子类型接口，`ToolRegistry` 通过 `AnyMCPClient` 联合类型统一处理。

---

## 6. 发现的问题与改进建议

| # | 问题 | 位置 | 影响 | 建议 |
|---|------|------|------|------|
| 1 | `close()` 不拒绝在途请求，且 `exit` 处理在 `closed=true` 时直接 return | `close()` / exit 监听 | 关闭时尚未返回的 `callTool` 要等满 15s 超时才失败 | `close()` 中调用 `rejectAllPending(new Error("MCP client closed"))` |
| 2 | `close()` 后再 `send()` 不会被拦截 | `send()` | 向已销毁的 stdin 写入，可能触发 `EPIPE` / 'write after end' | `send()` 开头增加 `if (this.closed \|\| !this.process) reject(...)` |
| 3 | 未监听 `stdin` 的 `error` 事件 | `connect()` | 子进程崩溃瞬间写入可能抛出未捕获异常 | `this.process.stdin?.on("error", ...)` 转为 `rejectAllPending` |
| 4 | `callTool` 忽略 `isError` 字段 | `callTool()` | 工具执行失败被当作正常结果返回给模型 | `isError` 为 true 时加前缀（如 `[MCP Tool Error]`）或抛错 |
| 5 | `listTools` 不处理分页 `nextCursor` | `listTools()` | 工具数量多的 Server 只能拿到第一页 | 循环请求直到 `nextCursor` 为空 |
| 6 | 不响应 Server 发来的请求 / 通知 | `rl.on("line")` | 无法响应 `ping`、`notifications/tools/list_changed` 等 | 区分 `method` 存在的消息：对请求回 `result`/`error`，对通知做分发 |
| 7 | `serverName` 计算后从未使用 | 构造函数 | 死代码；正则 `^@.*\/` 对 `mcp-server-github` 无效果 | 删除，或用于日志前缀 |
| 8 | Windows 下 `shell: true` 且参数未转义 | `spawn()` | 参数含空格/特殊字符时会被 shell 拆分，存在注入风险 | 改用 `cross-spawn`，或仅对 `.cmd` 做显式处理 |
| 9 | `close()` 不等待进程真正退出 | `close()` | `pnpm dlx` 可能留下孙进程（Windows 上 kill 不会杀进程树） | `await once(process, "exit")`；Windows 可用 `taskkill /T /F` |
| 10 | 超时值写死 | `send()` | 慢工具（大仓库搜索）容易误超时 | 通过构造参数或 `callTool` 参数配置 |

---

## 7. 小结

- **传输层**：`child_process.spawn` 的三条 stdio 管道，按行分隔的 JSON-RPC 2.0。
- **协议流程**：`initialize` → `notifications/initialized` → `tools/list` → 多次 `tools/call` → kill。
- **并发模型**：自增 id + `pending` Map + 每请求独立超时。
- **容错**：进程错误 / 意外退出时批量拒绝在途请求，并带上 stderr 尾部便于排错；上层失败后降级为 Mock。
- **主要短板**：关闭路径不够干净（#1 #2 #9）、协议支持不完整（#4 #5 #6）。
