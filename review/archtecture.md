# Claude Code 架构综述

## 结论

从当前代码快照看，这个项目不是单一的命令行工具，而是一个本地 Agent 运行时平台，叠加了终端 UI、会话编排、工具执行、权限与沙箱、远程会话、插件/MCP/技能扩展等多层能力。  
它的核心形态可以概括为：

- 入口层：`bootstrap-entry.ts` -> `entrypoints/cli.tsx` -> `main.tsx`
- 交互层：`screens/REPL.tsx` + `components/` + 自研 `ink/`
- Agent 主循环：`query.ts` + `QueryEngine.ts`（headless/SDK 包装）
- 能力层：`commands.ts`、`tools.ts`、`services/mcp/client.ts`
- 执行层：`services/tools/*` + `tasks/*`
- 状态与持久化：`state/*` + `utils/sessionStorage.ts` + `memdir/*` + `services/compact/*`
- 安全层：`utils/permissions/*` + `utils/sandbox/*` + 各工具自身校验
- 远程层：`bridge/*` + `remote/*` + `cli/print.ts` + `cli/structuredIO.ts`

## 说明与边界

- 当前工作区是一个可正常构建的仓库根目录，能看到 `package.json`、`README.md`、`.git`；同时它也是一个恢复出来的源码树，`package.json` 明确标注为 restored snapshot。
- 从代码导入可以较明确地判断，这是一套基于 Bun、TypeScript、React、Anthropic SDK、MCP SDK 的客户端/Agent 运行时。
- 代码里大量使用 `feature('...')`、`process.env.USER_TYPE === 'ant'`、`src/...` 路径别名，说明它是同一代码库产出多个发行形态的产品。

## 总体架构图

下面改成 Mermaid 版总架构图，主展示不再依赖 SVG；对应源码保存在 [architecture-overview.mmd](architecture-overview.mmd)。

```mermaid
%% eyebrow: Architecture Map
%% caption: Claude Code 总体架构图
%% source: architecture-overview.mmd
%% linkLabel: Mermaid
flowchart TB
    U([用户输入<br/>SDK stdin<br/>远程事件])

    subgraph L1["Entry & Boot"]
        BOOT["bootstrap-entry.ts<br/>macro bootstrap"]
        CLI["entrypoints/cli.tsx<br/>fast path / mode routing"]
        MAIN["main.tsx<br/>init / commands / tools<br/>MCP / plugins / skills"]
    end

    subgraph L2["Interaction Surface"]
        REPL["screens/REPL.tsx<br/>Ink UI / session orchestration"]
        HEADLESS["cli/print.ts + structuredIO.ts<br/>headless / SDK transport"]
    end

    subgraph L3["Agent Runtime"]
        ENGINE["QueryEngine.ts<br/>session shell"]
        QUERY["query.ts<br/>streaming / tool turns<br/>compact / fallback / hooks"]
    end

    subgraph L4["Execution & Extension"]
        CMD["Commands"]
        TOOLS["Tools"]
        EXT["MCP / Plugins / Skills"]
        TASKS["Tasks / Remote Sessions"]
    end

    subgraph L5["State & Safety"]
        STATE["AppState / transcript<br/>sessionStorage / memdir"]
        SAFE["Permissions / Sandbox<br/>policy guards"]
        OUT["Terminal UI / structured output"]
    end

    U --> BOOT --> CLI --> MAIN
    MAIN --> REPL
    MAIN --> HEADLESS
    REPL --> QUERY
    HEADLESS --> ENGINE
    ENGINE --> QUERY

    MAIN -. loads .-> CMD
    MAIN -. loads .-> TOOLS
    MAIN -. loads .-> EXT

    QUERY --> TOOLS
    QUERY --> TASKS
    EXT --> TOOLS
    TOOLS --> STATE
    TASKS --> STATE
    CMD --> STATE
    SAFE -. guards .-> TOOLS
    SAFE -. guards .-> TASKS
    STATE --> OUT

    classDef entry fill:#111c36,stroke:#46dbff,color:#edf6ff,stroke-width:1.4px;
    classDef surface fill:#18254a,stroke:#7c8dff,color:#edf6ff,stroke-width:1.4px;
    classDef core fill:#0f2f43,stroke:#63efff,color:#edf6ff,stroke-width:1.6px;
    classDef capability fill:#1a213e,stroke:#ff8d68,color:#fff4ef,stroke-width:1.4px;
    classDef foundation fill:#162131,stroke:#8ce7ff,color:#edf6ff,stroke-width:1.4px;

    class U,BOOT,CLI,MAIN entry;
    class REPL,HEADLESS surface;
    class ENGINE,QUERY core;
    class CMD,TOOLS,EXT,TASKS capability;
    class STATE,SAFE,OUT foundation;
```

## 一组关键概念

| 概念 | 作用 | 代表文件 |
| --- | --- | --- |
| `Command` | 用户主动触发的本地命令，通常对应 `/xxx` | `commands.ts`, `types/command.ts`, `commands/*` |
| `Tool` | 暴露给模型调用的能力，带 schema、权限与执行逻辑 | `Tool.ts`, `tools.ts`, `tools/*` |
| `Task` | 长时或后台执行单元，本地 bash、子代理、远程代理都归一到任务模型 | `Task.ts`, `tasks/*` |
| `AppState` | 整个会话的聚合状态，覆盖消息、工具权限、MCP、任务、通知、插件等 | `state/AppStateStore.ts` |
| `QueryEngine` | headless/SDK 的会话包装层，持有跨 turn 状态并驱动 `query.ts` | `QueryEngine.ts`, `query.ts` |
| `StructuredIO` | SDK/headless 模式下的 stdio 控制协议适配层 | `cli/structuredIO.ts`, `cli/print.ts` |

这里最重要的区分是：

- `Command` 解决“用户如何控制系统”
- `Tool` 解决“模型可以调用什么能力”
- `Task` 解决“哪些执行需要跨时间持续存在”

## 1. 启动链路与模式分流

### 1.1 极轻量入口

严格说最外层入口是 `bootstrap-entry.ts`：

- 先执行 `ensureBootstrapMacro()`
- 再动态导入 `entrypoints/cli.tsx`

而 `entrypoints/cli.tsx` 本身只做最早期的 fast-path 分流，避免完整加载整个应用：

- `--version`
- 系统 prompt dump
- MCP/Chrome Native Host/Computer Use 的专用入口
- bridge/daemon/background session 等专用模式

也就是说，`bootstrap-entry.ts` + `entrypoints/cli.tsx` 负责极早期引导与模式分流，真正的“应用内核”仍然在 `main.tsx`。

### 1.2 `main.tsx` 是总装配器

`main.tsx` 是仓库里最重的中枢文件之一，负责：

- 解析 CLI 参数和运行模式
- 调用 `entrypoints/init.ts` 完成初始化
- 加载命令、工具、MCP 配置、插件、技能、Agent 定义
- 建立权限上下文、模型配置、远程配置
- 选择 interactive REPL 或 `--print` headless 路径

这里的设计特征很明显：  
项目不是“小而美的模块化入口”，而是“一个大总装配器 + 多个细分子系统”。

### 1.3 初始化阶段不是 UI 初始化，而是运行时初始化

`entrypoints/init.ts` 做的是运行环境级别的准备：

- 配置系统启用
- 安全环境变量和 CA 证书注入
- proxy / mTLS / upstream proxy
- 遥测初始化
- OAuth 账户补全
- 远程托管配置与策略限制的预加载
- scratchpad / LSP cleanup / 团队清理注册

这意味着它更接近“runtime bootstrap”，不是 React 应用常见的轻入口。

### 1.4 交互模式与 headless 模式共享 `query.ts`，但不共享同一层包装

- 交互模式：`replLauncher.tsx` -> `components/App.tsx` -> `screens/REPL.tsx` -> `query.ts`
- 非交互模式：`cli/print.ts` + `cli/structuredIO.ts` -> `ask()` -> `QueryEngine.ts` -> `query.ts`

二者差异主要在“输入输出介质”“是否需要会话包装层”“UI 是否存在”；底层的 turn loop 与工具运行时是共享的，但当前 REPL 并不直接走 `QueryEngine`。

## 2. 终端 UI 层

### 2.1 不是直接使用官方 Ink，而是自研/深改版终端渲染层

`ink/` 目录体量很大，包含：

- reconciler
- DOM 抽象
- renderer
- layout / yoga
- selection / search highlight / click / hover
- terminal diff 输出
- alt-screen / cursor / tab status / OSC/CSI/DEC 控制

这说明项目把终端 UI 当成核心产品能力，而不是仅把它当“打印文本的壳”。

### 2.2 `screens/REPL.tsx` 是交互态的整合中枢

`REPL.tsx` 负责把大量子系统编进一个会话：

- 消息列表和 prompt input
- 命令队列
- 权限弹窗
- 远程会话
- 任务列表
- IDE 集成
- 语音、提示、通知、compact、session restore
- MCP 连接管理
- 插件和技能变更监听

它不是一个“纯视图”文件，而是交互模式下的 orchestration layer。

### 2.3 顶层状态容器很薄

`components/App.tsx` 本身很薄，只负责挂几个 provider：

- `AppStateProvider`
- `StatsProvider`
- `FpsMetricsProvider`

真正复杂的是 `REPL.tsx` 和下游 hooks/components。

## 3. Agent 主循环

### 3.1 `QueryEngine.ts` 是 headless/SDK 的会话引擎封装

`QueryEngine` 把对话状态、权限拒绝、文件缓存、累计 usage、可中断控制等会话级信息包装成一个对象。  
它的主要价值是给 `ask()` / SDK / headless 路径提供一个可复用的会话包装层。

需要特别说明的是：当前交互式 REPL 直接调用 `query.ts`，并没有统一走 `QueryEngine`。  
所以更准确的关系是：

- `query.ts` 是共享的 turn loop
- `QueryEngine.ts` 是 headless/SDK 的 session wrapper

### 3.2 `query.ts` 是真正的 agentic turn 循环

`query.ts` 才是核心循环，负责：

- 规范化消息并构造 API 请求
- 处理 thinking / tool_use / tool_result
- 处理 auto compact / reactive compact / snip
- 处理 fallback、stop hooks、token budget
- 在 assistant 发出工具调用后进入工具执行轮次

换句话说，`QueryEngine` 更像会话外壳，`query.ts` 才是单轮多步执行状态机。

### 3.3 API 层与执行层是分离的

- `services/api/claude.ts`：模型请求、流式事件、beta header、provider 差异、usage/cost
- `services/tools/toolOrchestration.ts`：工具批处理与并发策略
- `services/tools/toolExecution.ts`：单个工具执行、权限、hook、telemetry、错误归类

`toolOrchestration.ts` 里一个很关键的设计是：  
会先按“是否可并发安全”分组，读类工具可批量并发，写类或不确定安全的工具走串行。

## 4. 命令、工具、技能、插件、MCP 的扩展模型

这是本仓库最强的架构特征之一：它不是只有一种扩展方式，而是至少五种。

### 4.1 命令系统

`commands.ts` 负责汇总内建命令，并按 feature gate 做裁剪。  
`commands/*` 下是大量本地命令实现，如配置、权限、插件、MCP、resume、review、tasks、bridge 等。

这一层面向“用户显式控制”。

### 4.2 工具系统

`tools.ts` 是模型工具注册中心，统一定义：

- 基础工具集合
- feature gate 裁剪
- deny rule 过滤
- simple mode / coordinator mode 特殊过滤
- MCP 工具合并策略

其中 `assembleToolPool()` 很关键，它是 REPL 和 headless 共用的工具池装配函数，避免两套运行时出现能力漂移。

### 4.3 技能系统

`skills/loadSkillsDir.ts` 表明“技能”是基于 Markdown + frontmatter 的 DSL：

- 可声明描述、when-to-use、参数、允许工具、模型、effort
- 可绑定 hooks
- 可限制路径作用域
- 可携带 shell/frontmatter 行为

技能更像“可热加载的 prompt/行为模板层”。

### 4.4 插件系统

`utils/plugins/pluginLoader.ts` 展示了插件是文件目录级扩展，支持：

- `plugin.json`
- `commands/`
- `agents/`
- `hooks/`

同时还有 marketplace、git 源、缓存、版本化目录、依赖校验、策略限制。  
插件比技能更重，属于“扩展包”级别。

### 4.5 MCP 系统

`services/mcp/client.ts` 是 MCP 适配核心，支持：

- stdio / SSE / streamable HTTP / WebSocket transport
- MCP tools / commands / resources
- OAuth 与 Claude.ai 鉴权
- elicitation URL 交互
- 结果持久化与输出裁剪

MCP 在这里不是“附属插件”，而是一等能力来源。  
它不仅能加工具，还能加命令、资源和交互流程。

### 4.6 Hook 系统

`utils/hooks/sessionHooks.ts` 说明 hook 也是一等扩展机制：

- 支持命令式 hook
- 支持内存函数 hook
- 绑定到会话事件
- 可由技能/插件/运行时动态注入

因此，这个系统不是“命令 + 工具”二元结构，而是“命令 + 工具 + hook + 技能 + 插件 + MCP”多重扩展结构。

## 5. 状态管理与持久化

### 5.1 `AppState` 是单会话聚合状态

`state/AppStateStore.ts` 的 `AppState` 非常大，包含：

- settings / model / permission mode
- tasks / foregroundedTask
- mcp / plugins / agentDefinitions
- notifications / elicitation
- fileHistory / attribution / todos
- remote bridge / remote session / companion / footer UI 状态

这说明项目采用的是“单大状态树 + 局部 hook/selector”的模式，而不是多 store 切片。

### 5.2 store 实现很轻

`state/store.ts` 是一个最小自定义 store：

- `getState`
- `setState`
- `subscribe`

它很轻，复杂度不在 store 机制本身，而在状态结构和副作用链路上。

### 5.3 transcript 是核心持久化介质

`utils/sessionStorage.ts` 负责：

- transcript JSONL 路径与读写
- 会话元数据
- message chain
- compact boundary / replay / restore
- remote task sidecar
- worktree/session title/agent setting 等会话附属数据

这意味着“恢复会话”在此仓库中不是附加功能，而是核心功能。

### 5.4 Memory 与 Compact 是长期会话必要设施

- `memdir/memdir.ts`：持久记忆目录、`MEMORY.md` 入口、类型化 memory 约束
- `services/compact/compact.ts`：长对话压缩、文件/技能再注入、hook 前后处理

可以看出该项目把“长期上下文可持续”当成第一类问题来设计，而不是仅依赖模型上下文窗口。

### 5.5 文件持久化补充了远程/会话输出链路

`utils/filePersistence/filePersistence.ts` 负责 turn 结束后把输出文件扫描并上传/登记，尤其服务于 BYOC 远程环境。

## 6. 任务与多 Agent 运行模型

### 6.1 `Task.ts` 定义统一任务抽象

任务类型包括：

- `local_bash`
- `local_agent`
- `remote_agent`
- `in_process_teammate`
- `local_workflow`
- `monitor_mcp`
- `dream`

说明系统把“后台 bash”“本地子代理”“远程代理”“协作 teammate”统一看作任务。

### 6.2 任务输出走文件，不只走内存

从 `Task.ts`、`tasks/LocalShellTask/*`、`tasks/LocalAgentTask/*` 可以看到：

- 每个任务都有 `outputFile`
- 任务状态与磁盘输出耦合
- UI 通过 task output 文件和状态汇总显示

这对长任务、后台任务、恢复任务都很重要。

### 6.3 本地 Agent 与远程 Agent 是对称设计

- `tasks/LocalAgentTask/LocalAgentTask.tsx`：本地子代理、消息队列、progress、transcript retain
- `tasks/RemoteAgentTask/RemoteAgentTask.tsx`：远程 session 轮询、sidecar 元数据、远程 review/ultraplan

本地和远程在实现细节不同，但都被纳入统一 task 面板和通知模型。

## 7. 远程、Bridge 与 SDK 模式

### 7.1 `bridge/` 与 `remote/` 解决的是两个方向的问题

- `bridge/*`：把本机暴露成远程可调度环境
- `remote/*`：本地客户端连接并消费远程会话

这两个方向不能混为一谈。

### 7.2 Bridge 是“把本机变成云端工作环境”

`bridge/bridgeMain.ts` 负责：

- 环境注册
- 轮询工作
- spawn session
- heartbeat / backoff / token refresh
- worktree 生命周期

这是一个接近 supervisor/worker 的远程控制层。

### 7.3 RemoteSessionManager 是“本地查看/控制远程会话”

`remote/RemoteSessionManager.ts` 负责：

- WebSocket 收远端 SDK 消息
- 处理 permission request / cancel
- HTTP 发送消息到远端 session

它更像“远程会话客户端适配器”。

### 7.4 Headless/SDK 模式是完整的一等模式

- `cli/structuredIO.ts`：stdio 协议、control request/response、权限回传
- `cli/print.ts`：`--print`、`stream-json`、RemoteIO、session state、hook/output 协调

说明 SDK 模式不是 REPL 的简化版，而是单独设计过的运行形态，只是共享底层 query/tool runtime。

## 8. 安全、权限与沙箱

### 8.1 安全模型分两层

第一层是工作区信任：

- `interactiveHelpers.tsx` 在 interactive 模式下先走 trust dialog
- 还会处理 `CLAUDE.md` 外链、`mcp.json` 审批等

第二层是工具权限：

- `utils/permissions/permissionSetup.ts`
- 各工具自己的输入校验与权限策略

这两个层次是分开的：  
“信任仓库”不等于“允许所有工具调用”。

### 8.2 权限系统是策略引擎，不只是弹窗

`permissionSetup.ts` 处理：

- permission mode 切换
- auto mode / plan mode 联动
- 规则载入
- 危险规则识别与剥离
- CLI preset 转换

它说明权限不是简单的 allow/deny，而是一个带模式迁移和来源追踪的上下文系统。

### 8.3 沙箱是独立适配层

`utils/sandbox/sandbox-adapter.ts` 负责把 Claude Code 自己的设置模型映射到 `@anthropic-ai/sandbox-runtime`。  
也就是说，沙箱不是零散嵌入在 BashTool 里，而是专门抽成一层。

## 9. 编译期 feature gate 是系统级设计

这个仓库最显著的横切设计之一，是大量使用 `bun:bundle` 的 `feature('...')`：

- 命令级裁剪
- 工具级裁剪
- ant-only/internal 能力裁剪
- bridge / daemon / voice / workflows / proactive 等模块按包编译剔除

这意味着同一个代码库承载了多个产品形态：

- 外部公开版本
- 内部 dogfood/ant 版本
- 有无特定能力的定制构建

因此很多文件会显得“分支很多”，这不是偶然，而是产品线策略直接映射到代码结构。

## 10. 目录职责概览

以下是按当前快照执行 `rg --files src/<dir>` 粗略统计的文件数，用来观察重心：

| 目录 | 文件数 | 说明 |
| --- | ---: | --- |
| `utils/` | 574 | 基础设施核心，覆盖权限、模型、会话、文件、日志、teleport、插件、bash 解析等 |
| `components/` | 406 | 终端 UI 组件层 |
| `commands/` | 213 | 用户命令体系 |
| `tools/` | 199 | 模型工具体系 |
| `services/` | 148 | API、MCP、compact、analytics、LSP、plugin service 等 |
| `hooks/` | 105 | 交互模式下的大量行为编排 |
| `ink/` | 100 | 自研终端渲染层 |
| `bridge/` | 33 | 远程控制/环境桥接 |
| `skills/` | 53 | 技能装载、bundled skills 以及随附 markdown/doc 资产 |
| `cli/` | 20 | headless/SDK/transport/handlers |
| `tasks/` | 14 | 长任务和后台任务模型 |
| `state/` | 6 | 会话状态定义和 store |

这个比例非常说明问题：  
项目的复杂度主要不在“业务 API 封装”，而在“本地运行时基础设施”。

## 11. 架构判断

### 11.1 优势

- 交互模式与 headless/SDK 模式共享底层 turn loop 与工具运行时，复用度高。
- Command / Tool / Task / MCP / Skill / Plugin 的分工清晰。
- 权限、信任、沙箱、策略限制是系统级设计，不是事后补丁。
- 对长会话问题考虑很深，memory、compact、transcript restore 都是一等能力。
- 自研 `ink/` 让终端交互能力远超普通 CLI。

### 11.2 代价

- `main.tsx` 和 `screens/REPL.tsx` 明显承担了过多 orchestration 责任，认知负担很高。
- `AppState` 很大，跨子系统耦合不可避免。
- feature gate、插件、技能、MCP、hooks 叠加后，行为组合空间非常大，排查问题会比较难。
- `utils/` 体量极大，说明基础设施能力丰富，但也意味着“隐式依赖”很多。

### 11.3 我对这个仓库的总体定位

它本质上是一个“终端里的 Agent 操作系统”：

- 有自己的 UI 渲染层
- 有自己的命令面
- 有自己的工具协议
- 有自己的任务调度
- 有自己的插件与技能生态
- 有自己的安全边界
- 有自己的远程执行与 SDK 协议

所以阅读它时，不应该把它当作一个普通 React 项目，也不应该只把它当成一个 CLI。

## 12. 推荐阅读顺序

如果要继续深入，我建议按下面顺序读：

1. `bootstrap-entry.ts` -> `entrypoints/cli.tsx` -> `main.tsx`
2. `replLauncher.tsx` -> `components/App.tsx` -> `screens/REPL.tsx`
3. `query.ts` -> `QueryEngine.ts` -> `services/api/claude.ts`
4. `Tool.ts` -> `tools.ts` -> `services/tools/toolOrchestration.ts` -> `services/tools/toolExecution.ts`
5. `commands.ts` -> `tools.ts` -> `skills/loadSkillsDir.ts` -> `utils/plugins/pluginLoader.ts` -> `services/mcp/client.ts`
6. `state/AppStateStore.ts` -> `utils/sessionStorage.ts` -> `memdir/memdir.ts` -> `services/compact/compact.ts`
7. `Task.ts` -> `tasks/LocalShellTask/*` -> `tasks/LocalAgentTask/*` -> `tasks/RemoteAgentTask/*`
8. `utils/permissions/permissionSetup.ts` -> `utils/sandbox/sandbox-adapter.ts`
9. `bridge/bridgeMain.ts` 与 `remote/RemoteSessionManager.ts`

---

如果后续要继续做更细的拆解，最值得单独出文档的专题有四个：

- REPL 事件与状态流
- Tool/Permission/Hook 执行链
- MCP/插件/技能的扩展边界
- 远程会话与 bridge/SDK 协议

## 13. Claude Code 如何读取并理解代码

这一点最容易被误解。Claude Code 不是先把整个仓库做成完整索引再回答，而是先拿到系统提示、`CLAUDE.md`、git 快照、相关附件和记忆，然后在 `query.ts` 主循环里按需调用 `GlobTool`、`GrepTool`、`FileReadTool`、`LSPTool`、`BashTool` 等工具，逐步缩小范围、精确读取、把 `tool_result` 回写到消息流，再继续推理。

因此它对代码的“理解”本质上是一个迭代式工作流，而不是单次全量扫描。

对应的 Mermaid 源文件保存在 [code-understanding-flow.mmd](code-understanding-flow.mmd)。

```mermaid
%% eyebrow: Understanding Flow
%% caption: Claude Code 读取并理解代码流程图
%% source: code-understanding-flow.mmd
%% linkLabel: Mermaid
flowchart TB
    INPUT([用户请求<br/>附件 / @提及 / slash command])
    CONTEXT["装配上下文<br/>system prompt + CLAUDE.md<br/>git status + memories + diagnostics"]
    SAMPLE["QueryEngine / query.ts<br/>采样当前 turn"]
    DECIDE{"上下文是否足够?"}
    FINAL([输出回答<br/>tool summary / final result])

    TOOL["assistant 发起 tool_use"]
    EXEC["toolExecution.ts<br/>校验权限 / 并发策略 / 执行"]
    RESULT["tool_result<br/>文本片段 / 搜索命中 / 语义结果"]
    STATE["transcript + readFileState<br/>把新结果写回上下文"]

    subgraph SEARCH["按需检索代码"]
        GLOB["GlobTool<br/>先找文件范围"]
        GREP["GrepTool<br/>找符号 / 文本命中"]
        READ["FileReadTool<br/>直接读取源码文本<br/>补行号 / 分段返回"]
        LSP["LSPTool<br/>definition / refs / symbols / hover"]
    end

    INPUT --> CONTEXT --> SAMPLE --> DECIDE
    DECIDE -- 足够 --> FINAL
    DECIDE -- 不足 --> TOOL --> EXEC
    EXEC --> GLOB
    EXEC --> GREP
    EXEC --> READ
    EXEC --> LSP
    GLOB --> RESULT
    GREP --> RESULT
    READ --> RESULT
    LSP --> RESULT
    RESULT --> STATE --> SAMPLE

    classDef input fill:#111c36,stroke:#46dbff,color:#edf6ff,stroke-width:1.4px;
    classDef decision fill:#241f3b,stroke:#7c8dff,color:#edf6ff,stroke-width:1.5px;
    classDef tool fill:#122d42,stroke:#63efff,color:#edf6ff,stroke-width:1.5px;
    classDef search fill:#1a213e,stroke:#ff8d68,color:#fff4ef,stroke-width:1.4px;
    classDef result fill:#162131,stroke:#8ce7ff,color:#edf6ff,stroke-width:1.4px;
    classDef final fill:#132842,stroke:#67f3c5,color:#edf6ff,stroke-width:1.5px;

    class INPUT,CONTEXT,SAMPLE input;
    class DECIDE decision;
    class TOOL,EXEC tool;
    class GLOB,GREP,READ,LSP search;
    class RESULT,STATE result;
    class FINAL final;
```

### 13.1 时序图

如果更关心“谁在什么时候参与了这条链路”，下面直接给出 Mermaid 版时序图。它把 `processUserInput()`、`QueryEngine`、上下文装配、模型采样、工具执行、`tool_result` 回流以及 transcript / `readFileState` 更新放在了一条时间轴上；对应源码也保存在 [code-understanding-sequence.mmd](code-understanding-sequence.mmd)。

```mermaid
%% eyebrow: Sequence Diagram
%% caption: Claude Code 读取并理解代码时序图
%% source: code-understanding-sequence.mmd
%% linkLabel: Mermaid
sequenceDiagram
    autonumber
    actor User
    participant Input as processUserInput()
    participant QE as QueryEngine / query.ts
    participant Ctx as Context Builder
    participant Model
    participant Runtime as toolExecution.ts
    participant Tools as Grep / Glob / FileRead / LSP
    participant State as transcript / readFileState

    User->>Input: prompt / pasted files / slash command
    Input->>Ctx: getAttachmentMessages()
    Ctx-->>Input: @提及文件 / IDE 选区 / memories / diagnostics
    Input->>QE: normalized user message + attachments
    QE->>Ctx: fetchSystemPromptParts()
    Ctx-->>QE: systemPrompt + CLAUDE.md + gitStatus
    QE->>Model: messages + system prompt + tool schemas

    alt 首轮上下文足够
        Model-->>QE: final answer
    else 需要更多代码上下文
        loop 直到上下文足够
            Model->>Runtime: tool_use(Grep / Glob / FileRead / LSP)
            Runtime->>Tools: validate + permission + execute
            Note right of Tools: FileRead 默认直接读文本并加行号<br/>LSP 返回 definition / refs / symbols / hover
            Tools-->>Runtime: 文本片段 / 搜索命中 / 语义结果
            Runtime->>State: update readFileState + transcript
            Runtime-->>QE: user/tool_result message
            QE->>Model: re-sample with augmented transcript
        end
        Model-->>QE: final answer
    end

    QE->>State: persist transcript / usage / compact boundary
    QE-->>User: streamed answer / tool summary / final result
```
