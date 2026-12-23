# Cron 定时任务问题清单

> 审计范围：`src/cron/*`、`src/tools/cron-tool.ts`、`src/commands/cron.ts`、`src/index.ts` 中的 Cron 接入逻辑。
> 按严重程度排序，包含位置、问题、影响与修复建议。

## 🔴 严重（安全 / 失控风险）

### 1. Agent 可自主创建持久化定时任务，并以“当前全局角色”的权限执行，属于提权 / 持久化后门
- [x] **已处理**：`cron_manage` 仅允许 `owner` 角色调用（角色权限与工具执行双重拦截）；任务记录 `createdByRole`，执行时通过 `ToolRegistry.runWithRole()` 固定为其创建者角色并限制作用域；Agent 创建的 agent 型任务默认禁用并要求用户在终端执行 `/cron enable <id>` 确认（待确认任务不能通过 `run` 执行）；文件工具禁止修改 `.cron/` 存储文件。
- **位置**：`src/tools/cron-tool.ts`、`src/cron/service.ts`、`src/index.ts:109-116`
- **问题**：
  - `cron_manage` 对 `collaborator` 角色可用（`allow: "*"`，仅禁 `bash`）。
  - 任务执行时调用 `agentLoop(model, registry, ...)`，使用的是**全局 `ToolRegistry` 和当前 `currentRole`**，而不是创建任务时的角色或受限身份。
  - `collaborator` 可以注册一个周期性 agent prompt；之后当会话角色切到 `owner` 时，该任务会以 owner 权限运行（包括 `bash`、写文件等）。
  - 任务写入 `.cron/jobs.json` 后重启仍存在，且没有用户确认、审计拦截或任务层面的权限白名单。
  - `jobs.json` 也没有完整性保护，拥有写文件能力的 Agent 可直接改写它注入任务。
- **修复建议**：`cron_manage` 仅允许 owner（或显式授权）；在任务配置中记录创建者角色并在执行时降权/固定权限；对 agent 型任务要求确认；对敏感工具调用做任务级策略；考虑给 `jobs.json` 加内容校验或只通过受控 API 修改。

### 2. `timeout` 配置完全未生效，任务可能永久挂起
- [x] **已处理**：`CronService` 使用 `AbortController` + `Promise.race` 实现真实超时，超时后中止信号传入 `agentLoop` → `streamText({ abortSignal })`，并抛出结构化 `CronTimeoutError`；`executeJob` 的 `finally` 始终恢复 `running=false`，超时任务会记录为 `timeout`。
- **位置**：`src/index.ts:110`、`src/cron/service.ts:230-233`
- **问题**：`CronService` 把 `timeout` 传给 `runAgentPrompt(prompt, timeout)`，但 `index.ts` 的实现完全忽略 `timeout`，`agentLoop` 也没有超时或 `AbortSignal`。一次卡死的模型请求或工具调用会让 `state.running` 永远为 `true`，该任务再也不会执行后续调度，只能重启进程。
- **附带问题**：失败状态判断是 `err.message.includes("timeout")`，不是真正由超时机制产生。
- **修复建议**：给 `agentLoop`/模型调用传入 `AbortSignal` 并由定时器 abort；`executeJob` 用 `Promise.race` 或显式超时兜底；状态使用结构化错误类型而非字符串匹配。

### 3. 调度表达式缺少校验，可造成定时器忙循环 / 资源耗尽
- [x] **已处理**：`parseSchedule()` 校验间隔表达式范围（最小 1 秒、最大不超过 Node `setTimeout` 上限）、cron 字段数与合法性、下次触发延迟范围；`CronService.add()` 校验调度并限制任务总数（50 个）；`once` 任务同样校验过去时间与最大延迟。
- **位置**：`src/cron/parser.ts:11-37`
- **问题**：
  - `every 0s` → `intervalMs = 0`，形成持续空转调度。
  - `every 999999999999999999h` 等超大值超出 `setTimeout` 32 位上限，会被 Node 钳制为约 1ms，变成无限高频执行。
  - 没有最小间隔（例如至少 1 分钟或 1 秒）、任务数量上限、cron 表达式字段数/频率限制。
  - Agent 可循环创建大量高频任务，配合共享 budget，能快速耗尽 Token/CPU，且任务持久化后重启继续运行。
- **修复建议**：解析后校验 `intervalMs` 在 `[MIN_INTERVAL, MAX_INTERVAL]` 范围内且有限；对 cron 表达式做 `croner` 合法性与最短触发间隔校验；限制单用户任务数和调度频率。

### 4. 启动时已过期的 `once` 任务必定执行失败，且永远残留
- [x] **已处理**：`scheduleJob()` 对已过期的 `once` 不再执行，改为提示用户并自动移除；`add()` 拒绝创建已过期的一次性任务；`cronService.start()` 已移至 `builder` 初始化之后。
- **位置**：`src/cron/service.ts:155-157`、`src/index.ts:134` 与 `src/index.ts:154`
- **问题**：`start()` 在 `const builder` 初始化之前运行；`scheduleJob` 遇到 `once` 且时间已过会**同步**触发 `executeJob` → `runAgentPrompt` → `builder.build(...)`，命中暂时性死区抛 `ReferenceError: Cannot access 'builder' before initialization`。
  - 该路径也不会调用 `remove()`，失败计数每次重启重置，任务永远保持 `enabled` 的僵尸状态。
- **修复建议**：初始化所有依赖后再 `start()`；过期 `once` 明确处理（删除或执行后移除）；`executeJob` 调用改为 `void ...catch` 并保证清理。

### 5. `once` 执行路径缺少异常清理
- [x] **已处理**：定时器回调改为统一走 `runScheduledJob()`，通过 `try/catch/finally` 保证无论执行成功或抛错，一次性任务都会在 `finally` 中移除；日志写入与通知异常也被隔离捕获。
- **位置**：`src/cron/service.ts:167-172`
- **问题**：`executeJob` 抛错（如 `appendLog`/`notify` 异常）时，后面的 `remove()` 不会执行，一次性任务残留。

## 🟠 高危（可靠性 / 数据完整性）

### 6. 定时回调链缺少异常保护，单次异常导致该任务永久停止调度
- [x] **已处理**：新增 `runScheduledJob()` 包裹执行与清理逻辑，回调异常被捕获；`executeJob()` 中日志写入、通知、自动禁用持久化均做异常隔离，`finally` 保证周期任务仍会重新调度。
- **位置**：`src/cron/service.ts:167-172`
- **问题**：
  ```ts
  await this.executeJob(state);
  ...
  this.scheduleJob(state);
  ```
  `executeJob` 中 `store.appendLog`、`this.executor.notify` 等不在 try/catch 内。一旦磁盘写入失败或 notify 抛错，`await` 抛出，后续 `scheduleJob` 不会执行，且产生未处理的 Promise rejection（现代 Node 可能导致进程退出）。
- **修复建议**：回调包 `try/finally`，确保在 `state.config.enabled && this.running` 时重调度；所有日志/通知失败隔离处理。

### 7. 多任务并发共享全局状态，可能破坏主会话与工具权限上下文
- **位置**：`src/index.ts:113`、`src/agent/loop.ts:38`、`src/tools/registry.ts`
- **问题**：
  - `agentLoop` 开头调用模块级 `resetHistory()`，所有并发 Cron 任务和主对话共享同一份 loop-detection 状态；Cron 执行会清掉主会话的检测历史。
  - 所有任务共享同一个 `budget`、`UsageTracker`、`ToolRegistry`（含 `currentRole`、锁），且 cron agent 使用 `makePromptCtx()` 读取的是主会话的 `messages.length` / `sessionId`。
  - 多个任务同时触发时还可能并发争抢工具独占锁、输出交错，`notify` 与 Agent 的 `process.stdout.write` 会打断交互式终端输入。
- **修复建议**：为每次 Cron 执行创建独立上下文/独立 loop-detection 状态；明确任务级 budget 与并发上限（如全局单并发或队列）；固定执行角色；输出通过受控日志/通知通道而非直接写 stdout。

### 8. 持久化非原子写入，损坏后静默丢失所有运行期任务
- **位置**：`src/cron/store.ts:22-35`
- **问题**：
  - `saveJobs` 直接 `writeFileSync` 覆盖 `.cron/jobs.json`，进程崩溃/断电可能留下半截 JSON；`loadJobs` 解析失败直接 `return []`，随后任何 `persist()` 会用空列表覆盖原文件。
  - 读取失败与“确实没有任务”无法区分，也没有备份。
- **修复建议**：写临时文件后 `fsp.rename` 原子替换，保留 `.bak`；解析失败时告警并拒绝覆盖；对 JSON 结构做运行时校验。

### 9. `config` 来源任务的启用/禁用/自动禁用状态不会持久化，且允许被“删除”
- **位置**：`src/cron/service.ts:243-249`、`src/cron/service.ts:86`
- **问题**：
  - `persist()` 只保存内存中 `source === "runtime"` 的任务配置，再拼接磁盘上原有的 `source === "config"` 任务。对 config 任务调用 `disable()`、`enable()` 或失败自动禁用时，内存状态变了，但写入磁盘的仍是原来的 `enabled: true`，重启后恢复。
  - `remove()` 不检查 `source`，`cron_manage` 可删除 config 任务并返回成功，但重启后又出现（与 `types.ts` 中“config 不可删”的约定矛盾）。
- **修复建议**：统一持久化所有任务的最新状态（区分内置配置来源时只持久化覆盖字段）；`remove()` 拒绝 `source === "config"`。

### 10. 已禁用任务仍可通过 `runNow` 执行
- [x] **已处理**：`runNow()` 现在会拒绝执行已禁用任务；等待用户确认的任务也会返回明确提示。
- **位置**：`src/cron/service.ts:131-134`、`src/tools/cron-tool.ts:75-78`
- **问题**：`runNow` 不检查 `enabled`，失败后自动禁用的任务、手动禁用的任务都能被 Agent 通过 `cron_manage(action:"run")` 继续触发。
- **修复建议**：`runNow` 校验 `enabled`（或增加显式 `force` 参数并限制权限）。

## 🟡 中危（可观测性 / 运维 / 边界）

### 11. 调试日志无限增长且全量读入内存，还保存明文输出
- **位置**：`src/cron/store.ts:37-61`、`src/cron/service.ts:209-224`
- **问题**：`logs.jsonl` 只追加不轮转/清理；`getRecentLogs` 每次读取整个文件再解析，长期运行后 I/O 与内存压力明显。日志保存任务输出，可能包含文件内容、密钥等敏感信息，且使用默认文件权限。
- **修复建议**：按大小/行数轮转或保留 N 天；反向分块读取；日志脱敏与文件权限收紧。

### 12. 调度解析/运行错误被静默吞掉，列表显示误导
- **位置**：`src/cron/service.ts:173-177`、`src/cron/service.ts:119-130`
- **问题**：非法 cron 表达式只会 `console.log` 一次，任务仍保持 `enabled`，`/cron list` 状态显示为 `idle`，用户无法得知它从未被调度；也没有 `nextRunAt`、`lastError`、失败原因展示。
- **修复建议**：记录任务级 `lastError`/`nextRunAt`；`enable()`/`add()` 时先校验表达式并拒绝非法配置；列表显示错误状态。

### 13. `cron` 表达式没有下一次触发时间时会每分钟空转
- **位置**：`src/cron/parser.ts:40-42`
- **问题**：`msToNext()` 返回 `null` 时（无后续触发）回退为 `60000`，导致永远每分钟重新计算、任务永不结束也不告警。
- **修复建议**：区分“无下一次触发”，对 `once` 或不可达表达式自动禁用/移除并记录原因。

### 14. `disable`/`stop` 不取消正在执行的任务
- **位置**：`src/cron/service.ts:65-73`、`src/cron/service.ts:105-117`
- **问题**：禁用或停止服务只会清掉计时器；正在执行的 agent 任务仍会继续调用模型/工具、写日志、发通知，可能继续修改文件，且没有取消令牌。
- **修复建议**：为每次执行维护 `AbortController`；`disable`/`remove`/`stop` 时 abort；对正在执行的任务阻止后续副作用或至少标记取消。

### 15. `every` 间隔实际包含执行耗时，且不支持 `d` 等单位
- **位置**：`src/cron/service.ts:167-171`、`src/cron/parser.ts:11`
- **问题**：下一次定时在 `await executeJob` 之后才安排，实际周期 = 间隔 + 执行耗时，长期漂移；`every 1d` 等会落入 `new Cron()` 导致非法表达式。
- **修复建议**：基于计划时间计算下一次触发（或使用 croner 调度）；支持/明确拒绝天等单位；错误提示清晰。

### 16. 任务 ID 缺少格式校验
- **位置**：`src/tools/cron-tool.ts`、`src/cron/service.ts`
- **问题**：ID 仅做存在性判断，可包含空白、换行、控制字符、超长字符串等，影响日志/列表展示（日志注入、终端控制序列）并造成 `/cron enable id` 按空白切分时无法定位。
- **修复建议**：限制 ID 为 `[A-Za-z0-9_.-]{1,64}`，创建时校验；输出时转义控制字符。

### 17. 未注册的 `handler` 被当作成功执行
- **位置**：`src/cron/service.ts:236-240`
- **问题**：`handler` 不存在时返回一段提示文本，`executeJob` 判定为 `success` 并记录，无法发现配置错误。
- **修复建议**：未知 handler 抛出错误或返回结构化失败；建立 handler 注册表统一校验。

## 🟢 低危 / 体验问题

18. **错误分类脆弱**：用 `err.message.includes("timeout")` 判断超时（`src/cron/service.ts` 中 `executeJob`），会误判普通错误为 timeout。建议使用自定义错误类型/`AbortError`。
    - [x] **已处理**：已改为结构化 `CronTimeoutError` 类型判断（`err instanceof CronTimeoutError`），不再依赖错误消息字符串匹配。
19. **`load()` 重复调用不清理旧状态**：会覆盖 `jobs` Map 但旧定时器未清理，可能留下幽灵调度，且不停止正在执行的任务。建议幂等化并先 `stop()`/清理。
20. **`scheduleType` 与实际解析结果可能不一致**：`cron-tool.ts` 用字符串前缀猜类型并存入配置，真实类型由 `parser.ts` 决定；目前不影响调度，但会造成数据不一致和展示误导。
21. **一次性任务错过执行语义不清晰**：未来的 `once` 任务在停机期间错过时间，重启后会立即执行；没有“跳过错过执行”的策略说明。
    - [x] **已处理**：已明确为“跳过并提示”——重启时发现已过期的 `once` 任务会提示并移除，不再立即执行；运行期间创建已过期的 `once` 任务会被直接拒绝。
22. **通知内容未过滤控制字符**：Agent 输出直接拼接进 `notify` 和日志，可能污染终端或伪造日志行。
23. **帮助信息与实际能力不一致**：`/cron` 命令帮助未包含 `remove/run` 等工具能力，与 `cron_manage` 的能力面不一致。

## 建议修复优先级

1. 先修 **#2 真实超时、#4 启动 TDZ、#5/#6 调度链异常保护**（避免任务静默死掉/挂死）。
2. 再修 **#1 权限与持久化后门、#3 表达式/频率校验、#7 并发隔离**（安全与失控风险）。
3. 然后处理 **#8~#10 数据一致性与禁用语义**。
4. 最后补 **#11~#17 可观测性、日志轮转和输入/配置校验**，以及低危项。
