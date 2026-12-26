# Trace Review

**Trace Review** 在本机查看和搜索 AI Agent 的运行轨迹。你可以回看 Claude Code、Codex 等编程工具的本地会话，也可以离线导入 Harbor 标准 ATIF 轨迹，复盘研究和评测中的 rollout。

从一条失败的命令出发，展开工具参数和返回值，沿时间线查看 Agent 接下来做了什么。第一次使用 Harbor 可以从[导入指南和示例文件](docs/harbor/README.md)开始。

![screenshot](docs/images/screenshot-v0.0.18.png)

## 特性

| | |
|---|---|
| **Native App** | macOS 原生应用窗口(AppKit + WKWebView):双击即用,有 Dock 图标和菜单栏;同一 server 期间任意浏览器访问 `127.0.0.1:7860` 亦可,两边共存 |
| **Providers** | Claude Code(`~/.claude/projects`)、Codex CLI(`~/.codex/sessions` + `archived_sessions`,支持 v0/v1/0.148 三代格式,含压缩的 `.jsonl.zst` 归档)、OpenCode(`~/.local/share/opencode/storage`,session/message/part 三层存储自动聚合)、pi(`~/.pi/agent/sessions`)、Antigravity 桌面客户端与 CLI(`~/.gemini/antigravity/conversations` + `~/.gemini/antigravity-cli/conversations`,SQLite + protobuf 自动解码,含 WAL 与官方标题)、通用 `.jsonl`/`.ndjson`/`.db` 手动导入 |
| **Harbor** | 点 `Harbor Import` 查看格式示例并导入一个或多个 JSON / JSONL 文件，按 rollout 独立阅读、搜索和管理本地副本 |
| **Home** | 点左上角 Trace Review 返回首页，继续上次复盘，查看最近打开、收藏和近 5 分钟内更新的会话 |
| **Session Library** | 搜索标题、项目、文件、分支、首句预览、模型或短 ID。可按来源、项目、模型和时间组合筛选，回车打开首条，点击定位按钮找回当前会话。连续同日同来源同项目重名记录默认展开，支持折叠 |
| **Trajectory** | 虚拟滚动的完整轨迹:user/assistant/reasoning/tool call+result/system/error/compaction/unknown,连续工具调用自动聚合,可展开 |
| **Request Boundaries** | 每个 model request 一条分隔线(带模型名与耗时)——看清一个 run 到底拆了多少次真实请求 |
| **Synthetic 识别** | `(continuing)`、compact-summary、isMeta、injected 等 harness 合成消息全部标出,方便研究 harness 行为 |
| **Timeline** | 时间线支持缩放、平移、点击跳转和折叠。用 Prompts 查找每一轮用户消息，也可直达首条提问、首个错误和末轮回答 |
| **Search** | ⌘F 检索当前筛选中的消息、工具参数、完整原始输出、路径和请求 ID。点击命中计数翻页，用 All +N 临时扩展到全部事件。Enter 和 Shift+Enter 跨页跳转，Esc 清空并返回原位置 |
| **Filters** | 常用及已启用的筛选保持可见，其余选项从 More 展开。Errors 同时显示调用和结果，点击顶部错误数可逐项定位 |
| **Inspector** | 工具行点击展开，按 Inspect call 或 Inspect result 打开右栏，查看元数据和可复制的原始 JSON |
| **Files Changed** | 文件变更列表(±行数),点击跳回产生修改的 trace event |
| **Live Tail** | 通过 fs.watch 与 SSE 跟踪会话。断线后自动校对版本，文件被截断或替换时重载 |
| **Token/Stats** | Elapsed 为总时间跨度。Active 估算各请求内相距不超过 5 分钟的事件区间与成对工具调用的时长，重叠只计一次，缺少有效时间戳时显示 —。另有请求数、工具数、错误数和令牌用量 |

侧栏右缘可拖动，双击恢复默认宽度。收藏和最近 20 条会话的阅读位置保存在当前应用或浏览器的本地存储里，搜索词仅在当前窗口会话内保留。首次打开历史会话从开头读起，近期活跃会话默认跟随末尾。来源文件有变化时，请使用 **Reload session** 同步正文、搜索和详情。

**隐私**:完全本地运行(仅绑定 `127.0.0.1`),无 telemetry、无上传、无外部请求;本地变更接口校验本机 `Host` 与同源请求头,打开浏览器使用 `execFile` 独立传参。trace 内容(源码、密钥、prompt)一律视为不可信输入:Markdown 渲染采用 escape-first 策略,链接仅允许 http(s),JSON 树通过 React 节点渲染,全站唯一一处 `dangerouslySetInnerHTML` 的输入已先行全量转义。

## 快速开始

**macOS(Apple Silicon)**:从 [Releases](https://github.com/Picrew/trace_view/releases) 下载 `Trace-Review-<ver>-arm64.dmg`,拖入 Applications 即可。双击打开的是**原生应用窗口**(无需浏览器),自包含 Node 运行时,不装任何依赖。应用运行期间想切回浏览器:`File → Open in Browser`(⌘B),或直接访问 `http://127.0.0.1:7860` — 两边连的是同一个本地 server。

首次打开若被 Gatekeeper 拦截(未签名),右键 → 打开,或:

```bash
xattr -d com.apple.quarantine "/Applications/Trace Review.app"
```

**从源码运行**(网页模式):

```bash
npm install
npm run build
npm start          # 启动并自动打开浏览器(127.0.0.1:7860)
```

或直接:

```bash
npx tsx src/cli.ts             # 开发模式(无需 build)
./bin/trace-review.mjs         # bin 入口(优先用 build 产物)
```

CLI 参数:

```
trace-review [--port 7860] [--no-open]
            [--claude-dir <path>]   # 默认 ~/.claude/projects
            [--codex-dir <path>]    # 默认 ~/.codex/sessions
            [--opencode-dir <path>] # 默认 ~/.local/share/opencode/storage
            [--pi-dir <path>]       # 默认 ~/.pi/agent/sessions
            [--agy-dir <path>]      # 默认 ~/.gemini/antigravity/conversations + antigravity-cli/conversations(可重复)
            [--dir <path>]…         # 额外扫描目录(可重复)
```

开发模式(前端热更新 + API 热重载):

```bash
npm run dev        # vite(5173,代理 /api)+ tsx watch
```

## 导入本地会话

点会话库右上角的 **+**，输入本机文件或目录的绝对路径，按回车或点 **Open**。macOS 应用也可以点 **Choose file or folder…** 直接选择。应用沿用本地文件，自动识别 Claude Code、Codex、OpenCode、pi、Antigravity 和通用轨迹。只找到一条会话时会直接打开。

## 离线导入 Harbor

点左侧搜索框下方的 **Harbor Import**，先查看[格式说明和三个可直接试用的示例文件](docs/harbor/README.md)。点击文件名切换预览，点 **Copy example** 复制示例。确认文件内容后，点底部 **Import files…** 选择一个或多个 `.json` / `.jsonl` 文件，可以混选两种格式。

熟悉格式后，也可以把文件拖到说明面板或侧栏入口。已有副本时，点 **Harbor** 筛选，点旁边的 **Import** 重新打开说明。

| 文件内容 | 处理方式 |
|---|---|
| Harbor trial 的 `agent/trajectory.json` | 读取 [ATIF](https://github.com/harbor-framework/harbor/blob/main/docs-mintlify/agents/atif.mdx) 的 `steps`，内嵌的 `subagent_trajectories` 单独列出 |
| `trajectory.native.json`、研究导出的 `rollouts.jsonl` | 支持 `messages`、`prompt` 与 `completion` 消息数组，也可用 `trajectory` 包裹 |
| 多条轨迹 | JSON 数组、`trajectories` 数组或一行一条的 JSONL，每条独立打开。逐步写入的 JSONL 会合成一条轨迹，`step_id` 回到 1 时另起一条 |

导入后自动打开第一条新增轨迹。从 **Harbor** 筛选器可以按任务、文件名、模型或 ID 查找。用 **Remove copies…** 移除当前轨迹或当前筛选出的全部副本。副本保存在 `~/.trace-review/harbor/`，重启后仍可离线查看，原文件不变。

- 重复记录会跳过。批量导入时，损坏的行不影响其余有效记录，每个文件最多显示 5 条问题详情。
- 请选含实际步骤或消息的文件。只有评分的 `result.json` 和仅含路径的索引无法还原轨迹。应用不会跟随记录中的路径或访问远程资源。
- JSONL 按行处理。单个 JSON 文件、单行 JSONL 或同一条连续步骤序列的上限为 64 × 1024² 个 UTF-16 码元。大批量数据建议用一行一条 rollout 的 JSONL。

应用运行时，也可以通过本地接口传入一个或多个绝对路径。返回值 `results` 按文件给出 `imported`、`duplicates`、`skipped` 和 `issues`。

```bash
curl -sS http://127.0.0.1:7860/api/import/harbor \
  -H 'X-Trace-Review: 1' -H 'Content-Type: application/json' \
  -d '{"paths":["/absolute/path/trajectory.json","/absolute/path/rollouts.jsonl"]}'
```

## 测试与检查

```bash
npm run test:navigation  # 构建并运行独立的浏览器回归，默认使用 macOS Chrome，可通过 CHROME_PATH 指定路径
npm run test:harbor      # 浏览器回归，覆盖格式预览、示例复制、多选、拖入、去重和本地路径导入
npm run test:workflow    # 浏览器回归，覆盖会话库、续读、长轨迹、分页检索和文件变化
npm test           # 135 个测试(parsers / run-builder / API / UI 渲染 / live tail / 稳定性回归)
npm run typecheck  # server + web 双 tsconfig
npx tsx scripts/e2e-check.ts  # 真实浏览器 e2e(需 Chrome)
node scripts/bench-parse.ts    # 用本机最大的真实 trace 跑解析基准
npm run package:mac            # 打包 .app + .dmg(Swift 壳 + Node SEA 单文件,无需用户装 Node)
```

## 架构

```
~/.claude/projects  ~/.codex/sessions  opencode/storage  ~/.pi/agent
        antigravity(+cli)/conversations  手动导入
        └─────────────────┴────────┬────────┴──────────────┴──────────┘
                                   ▼
   Claude / Codex / OpenCode / pi / agy / Harbor / Generic    src/core/adapters/
                                   ▼
             Unified Trace Schema (12 event kinds)        src/core/schema.ts
                       ▼
     ┌─────────────┬───────────────┬──────────────┐
     ▼             ▼               ▼              │
  SQLite-less    RunCache(LRU)   RunWatcher      │
  JSON cache     + parse          fs.watch+SSE   │
     └─────────────┴───────────────┴──────┬───────┘
                                          ▼
                    React UI(虚拟滚动 / Canvas timeline)web/
```

- **统一 Schema**:所有 provider 归一化为 12 种 event kind;每个 event 记录源文件字节偏移(`loc`),原始 JSON 按需读取,normalization 永不丢数据,未识别行保留为 `unknown`。
- **Adapter 契约**:`detect / createState / parseLine / finalize`,逐行解析 + 跨行状态(state),完整解析与 live tail 复用同一代码路径。
- **性能**:字节级 offset 流式读取;437MB 真实 trace 1.2s 解析完;UI 虚拟滚动 + 自适应截断(超大 run 降低预览预算)。
- **格式研究**:各 provider 格式的逐字段结论见 [`docs/trace-format-research.md`](docs/trace-format-research.md)(基于本机真实样本,含 request boundary 推导、synthetic 识别规则、token 去重策略)。

## 项目结构

```
src/core/           统一 schema + adapters + run-builder(纯函数,可单测)
src/core/opencode-projector.ts  OpenCode 三层存储 → 虚拟 JSONL 投影
src/core/agy-projector.ts       agy 会话 SQLite+protobuf → 虚拟 JSONL 投影
src/server/         http server / 扫描器 / RunCache / SSE watcher
src/cli.ts          CLI 入口
src/shell/          macOS 原生窗口壳(AppKit + WKWebView,swiftc 编译)
web/                React + Vite 前端
tests/              fixtures + 单测 + jsdom UI 渲染测试 + live tail 测试
docs/               格式研究文档、发布说明、截图(见 docs/README.md)
bin/                trace-review 启动器
scripts/            dev / bench 脚本
```

## 设计决策记录

- **macOS 用 Swift 原生壳,而非 Tauri**:`src/shell/main.swift`(AppKit + WKWebView,~120KB,swiftc 直接编译)包住现有 SEA 单文件 server,`/api` 契约零改动。Tauri 需要 Rust 工具链和一整条新构建链,且本项目打包仅面向 macOS —— 若未来要跨平台,Tauri 仍是候选路线。前端与 API 完全解耦(`fetch /api/*`),网页模式照常可用。
- **Web 优先**(MVP 阶段):`127.0.0.1` 本地 server + 浏览器起家,原生壳是 v0.0.7 加上的,两者共用同一 server、可同时开。
- **元数据缓存用 JSON 而非 SQLite**:`node:sqlite` 在当前 Node 上仍是实验性 API;缓存接口(`Library`)已隔离,替换为 SQLite 时不动业务代码。
- **Codex `event_msg` 以 `response_item` 为权威**:item_completed/token_count 等流式事件与 response_item 重复,仅提取 FileChange 与 token 用量,其余计入 warnings 不丢弃。

## 版本历史

每个版本的变更见 [CHANGELOG.md](CHANGELOG.md),完整发布说明在 [`docs/releases/`](docs/releases/)。

## Roadmap(V2+)

- [ ] DeepSeek Harness adapter
- [ ] Annotation(notes / suspicious / bug 标记,本地 SQLite 存储)
- [ ] Trace Compare(同一任务多 run 对比:duration / tokens / tools / diff)
- [ ] 自动异常检测(repeated command / file-read 循环 / token 激增)
- [ ] Subagent 树视图(跨文件 lineage 拼接)
- [x] macOS 原生窗口壳(v0.0.7,Swift/AppKit 实现,取代原 Tauri 计划)
