# Changelog

All notable changes to Trace Review. 每个版本的完整发布说明见 [`docs/releases/`](docs/releases/)。

版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)。`0.x` 阶段的接口与存储格式可能变动。

## [0.1.1] — 2026-12-26

### Fixed
- 搜索、工具详情和原始 JSON 跟随同一版正文。源文件被替换时提示重载，暂时不可用时保留查询并允许重试。刷新会话库也会同步当前轨迹。
- 检索覆盖第 200 条之后的命中，支持翻页和反向查找。默认保留 Errors 等筛选范围，用户可临时扩大到全部事件。

### Added
- 首页新增继续复盘、最近打开、收藏和近期活跃。会话库支持短 ID、模型、项目和日期筛选，可折叠连续重名记录、定位当前会话、调整宽度。
- 可检索用户消息目录，跳到首问、首错或末轮回答。时间线可折叠，总跨度与估算活跃时间分别展示。

[完整发布说明](docs/releases/v0.1.1.md)

## [0.1.0] — 2026-12-16

### Release
- 将 v0.0.24 至 v0.0.26 的 Harbor 离线导入、格式示例和本地会话查看功能整合为 v0.1.0 正式版。支持 Harbor 标准 ATIF 轨迹，也可批量导入研究用的 JSON 和 JSONL 文件。
- 从 v0.0.26 升级时，已有会话和离线副本无需迁移。解析、存储和界面行为保持不变。

[完整发布说明](docs/releases/v0.1.0.md)

## [0.0.26] — 2026-12-15

### Added
- 点击 Harbor Import 先打开离线格式说明。可切换预览并复制 ATIF、原生消息和批量 JSONL 示例，再从面板底部选择文件。
- 新增[中文导入指南和可用样例](docs/harbor/README.md)。保留侧栏拖放、来源筛选和 `+` 通用导入。

[完整发布说明](docs/releases/v0.0.26.md)

## [0.0.25] — 2026-12-15

### Changed
- 会话库始终显示 Harbor 导入入口。首次点击即可选择文件，导入后可分别点击 Harbor 筛选和 Import 继续添加。
- `+` 统一打开本地轨迹文件或目录，macOS 支持系统选择框，浏览器保留路径输入。单条导入成功后直接打开并定位。

[完整发布说明](docs/releases/v0.0.25.md)

## [0.0.24] — 2026-12-15

### Added
- 从会话库主动选择或拖入多个 Harbor JSON / JSONL 文件。支持 ATIF 步骤、原生消息和研究 rollout，每条轨迹独立打开。
- 支持按文件、任务、模型和 ID 查找离线轨迹，查看评分、执行状态、工具调用和原始步骤。可移除当前副本或筛选出的副本。
- 增加本机批量导入接口，按文件反馈新增、重复和跳过数量。原有本地扫描和实时会话保持独立。

[完整发布说明](docs/releases/v0.0.24.md)

## [0.0.23] — 2026-12-15

### Changed
- 工具行点击后在原处展开，通过 Inspect call 和 Inspect result 分别查看详情。大分组按视口渲染子项。
- 切换会话时记住阅读位置、已展开的内容、筛选和当前搜索结果。窄窗下收起左栏，保留常用筛选和搜索。
- 顶部错误计数支持依次跳转。失败命令可查看上下文，符合条件时可跳到后来成功的同一命令。

### Fixed
- Errors 筛选保留失败结果对应的命令。搜索会定位到分组内具体工具，并展示预览之外的命中片段。
- 从搜索、文件或时间线跳转到被隐藏的事件后，可恢复原筛选与阅读位置。文件缺少增删行数时显示未知。

[完整发布说明](docs/releases/v0.0.23.md)

## [0.0.22] — 2026-12-15

### Changed
- 会话库仅渲染视口附近的会话，保留日期分组、吸顶标题和筛选。
- 长工具输出的预览独立保存，较大的参数、结果和补丁随工具行展开加载。全文搜索和原始 JSON 仍可查看完整源记录。
- 已解析的会话缓存按条数、估算体积和空闲时间回收。隐藏页面 30 秒后暂停实时订阅，返回时按版本同步。

### Fixed
- 收起工具行时不再被自动定位重新展开。工具参数为字符串时，摘要正确显示文本。

[完整发布说明](docs/releases/v0.0.22.md)

## [0.0.21] — 2026-12-14

### Changed
- Live 会话使用带版本的快照启动和重连。文件重置会清空旧批次，Request 的 Token 和耗时跟随事件更新。
- 全文搜索按事件定位同一条记录中的多个结果，按需读取长输出，找到足够的结果后提前结束。Live 搜索只追加新命中。
- Codex 识别 `exec_command` 和命令退出码。Errors 计入失败的工具结果，聚合工具行可分别查看调用与结果。

### Fixed
- 检测文件替换和原地截断后增长，移除已删除文件的缓存。超长 JSONL 首行支持按需读到 8 MiB。
- OpenCode 支持导入 storage 目录并跟踪 message 和 part 的变化。重启时恢复手动导入，重新核对 Codex 标题索引。

[完整发布说明](docs/releases/v0.0.21.md)

## [0.0.20] — 2026-12-14

### Security
- **本地 API 安全加固**：`/api/open` 与 CLI 打开浏览器由 `exec` 改为 `execFile` 独立传参；`POST /api/import`、`POST /api/open`、`POST /api/quit` 增加本机 `Host`、`Sec-Fetch-Site` 与同源 / `X-Trace-Review` 校验；`pr-link` 增加 `http:` / `https:` 协议白名单校验。

### Fixed
- **Live Tail 重连失效与缓存过期**：`RunWatcher` 在最后一位订阅者离开时仅暂停监听，重连时自动恢复监听、轮询并同步增量；`GET /api/runs/:id` 与 `raw` 统一校验所有 Provider 的磁盘大小与修改时间，`reparseAndReset` 原子替换完整 `ParseHandle`（含 `virtualRaw`）；SSE `reset` 改为前端原位刷新，不清空筛选、搜索词与 Inspector。
- **增量解析与手动导入持久化**：正在写入的未闭合半行 JSON 不再误记为 `unknown` 损坏行；手动导入的外部 `.jsonl` / `.db` / OpenCode 目录在刷新库后持续保留；`?refresh=1` 仅增量更新变动文件。
- **Codex Token 重复计入与 Timeline 耗时偏大**：Codex 轮次统计不再把 `cached_input_tokens` 重复加进 `input_tokens`，改按 `total_token_usage` 轮次差值计算并单独展示缓存命中量；Timeline 模型区间不再把用户空闲等待时间算入上一次请求。
- **长输出全文搜索不完整**：移除工具参数 2,000 字符搜索上限，对被预览截断的事件自动穿透读取原始文件（含 `.zst` 与虚拟投影）并标记 `matchedInRaw`，同时补充隐藏命中提示与上限 `+` 标记。
- **标题同步、ID 一致性与界面交互**：修复 `CodexTitleIndex` 并发读取与重命名同步；统一 `pi` 和旧版 Codex v0 的摘要与全量 `sessionId`；修复 Timeline 跨轨道点击命中偏移；同步 URL `#run=` 深链（含 macOS 壳 `Open in Browser` 与冷启动等待）；工具行增加独立 `Inspect call` / `Inspect result` 入口。

[详情 →](docs/releases/v0.0.20.md)

## [0.0.19] — 2026-12-14

### Added
- **Antigravity 桌面客户端与 CLI 双目录合并扫描**：除了 `~/.gemini/antigravity-cli/conversations`，现在默认同时扫描桌面客户端目录 `~/.gemini/antigravity/conversations` 并按文件名去重。`--agy-dir` 改为可重复参数，手动导入也支持 `.db` 文件。
- **官方会话标题与来源标注**：从同级 `annotations/<cascadeId>.pbtxt` 读取重命名后的官方标题，与 Antigravity 客户端侧栏保持一致，并在 Run header 标注 `Antigravity App` / `Antigravity CLI` 及子代理父级关系。
- **桌面端错误步骤与工具补齐**：解析 `step_type=17`（API 重试与终止错误）为 `error` 事件；`webview_browser` 归入 Web 轨道，`invoke_subagent`/`send_message`/`update_focus` 归入 Agent 轨道；`write_file`/`edit_file`/`read_file`/`run_command` 优先展示路径与命令摘要。

### Fixed
- **桌面端 WAL 实时感知与无痕只读**：活跃会话写入 `<id>.db-wal` 时，`statAgyDb` 与 `RunWatcher` 同步感知大小和更新时间，且忽略 0 字节空闲 `-wal` 避免旧会话被顶到最前；空闲库改用 `immutable=1` 打开，不再留下 `-wal`/`-shm` 侧车文件。
- **子代理 ID 碰撞与项目名 UUID**：改从 `trajectory_meta.cascade_id` 取会话真实 ID，避免子代理与父会话互相覆盖；忽略桌面端 `trajectory_metadata_blob.18` 里的 UUID `project_id`，改取 `cwd` 目录名。
- **错误详情乱码与状态误判**：将 `step_payload.31` 与 `error_details` 按 protobuf 子消息解码，去掉前缀乱码；`status=5`（压缩清空）和 `status=1/2`（运行中）不再误标为错误。
- **macOS SEA 打包无法加载 `node:sqlite`**：esbuild CJS 打包产物中 `import.meta.url` 为 `undefined`，此前会导致独立 `.app` 静默跳过 Antigravity SQLite 库。现改为优先通过 `process.getBuiltinModule('node:sqlite')` 加载。

[详情 →](docs/releases/v0.0.19.md)

## [0.0.18] — 2026-12-07

### Added
- **Antigravity CLI (`agy`) provider**：逆向解析 `~/.gemini/antigravity-cli/conversations/<cascadeId>.db` 的 SQLite + protobuf 存储，经虚拟 JSONL 投影接入统一 schema，支持 Timeline、Search、Inspector 与 live tail。

[详情 →](docs/releases/v0.0.18.md)

## [0.0.17] — 2026-11-17

### Added
- **Turn 参数可见**：每个 Request 分隔行现在带 turn 级参数——
  - **Codex**：`effort` / `approval_policy` / `sandbox_policy`（如 `xhigh · never · danger-full-access`），来自 `turn_context`；每个 turn 的 token 用量（`↑in ↓out`，来自 `token_count.last_token_usage`）。
  - **Claude Code**：`effort` / `thinking` / `max_tokens`（来自 `api-request` 参数）与 `permission-mode`（如 `xhigh · bypassPermissions · thinking:adaptive`）。
- **Session 级信息进 header**：总花费 `$`、行数 `+/−`（`cost-state`）；session 里创建的 **PR 链接**（`pr-link`，可点击）；subagent 名（`agent-name`）。
- **噪音清理**：`api-request` / `api-request-blob` / `api-request-shape` / `tools-used` / `file-history-*` / `permission-mode` 等簿记行不再作为 unknown 事件刷屏（实测一个 CC session 从 220 条 unknown 降到 0），权限模式转由 boundary 行承载。

[详情 →](docs/releases/v0.0.17.md)

## [0.0.16] — 2026-11-17

### Fixed
- **Session 标题与官方 UI 一致**：之前列表标题取"第一条用户消息"，和 Claude Code / Codex 里看到的标题对不上。现在：
  - **Claude Code**：读取 `ai-title` 行（v2.1.270+ CLI 自动生成、随对话刷新，取最新值）；用户手动改过的 `custom-title` 永远优先。大会话的标题行落在 head 512KB 之外时，用 tail 兜底再扫一次。
  - **Codex**：rollout 文件里没有标题——官方标题存在 `~/.codex/session_index.jsonl`（`thread_name`），现在按 sessionId 关联读取（含 mtime 缓存；索引变化时自动失效重扫）。归档会话不在索引里，仍回退首条用户消息。
  - 详情页标题与列表保持同源（同一索引标题）。

[详情 →](docs/releases/v0.0.16.md)

## [0.0.15] — 2026-11-13

### Fixed
- **fenced 代码块不高亮**：整块代码（``` 围栏）里的命中现在也标出；之前只有行内代码和正文高亮。
- **链接被高亮截断**：命中落在 URL 里时 href 被截成半截；现在链接走占位符保护（URL 完整、链接文字仍高亮）。
- **reasoning 命中看不到 mark**：命中在 200 字符预览之外时窗口自动滑到命中位置。

### Changed
- **搜索弹层不再常驻**：结果返回和 Enter 步进时自动收起，↓ 重新展开。
- **跨行匹配**：查询里的空格可命中源文本中被换行断开的词（空白折叠后匹配）。

[详情 →](docs/releases/v0.0.15.md)

## [0.0.14] — 2026-11-12

### Changed
- **搜索命中直接可见**：命中的文字在消息正文、reasoning、tool 输出、diff、路径里高亮；命中的行加琥珀标注；Timeline 上命中 span 描边、当前匹配实心。搜索结果回来时自动跳到第一个命中并滚动到屏幕中央。

### Added
- 搜索键盘导航：`⌘F` 聚焦、`Enter`/`Shift+Enter` 步进、`Esc` 清空，`n/N` 计数器与 ‹ › 按钮。
- reasoning 命中时自动展开；搜索弹层改为聚焦时展开、失焦收起。

[详情 →](docs/releases/v0.0.14.md)

## [0.0.13] — 2026-11-03

### Fixed
- **Codex 压缩归档不可见**：Codex 会把已结束的 rollout 原地压缩成 `.jsonl.zst`，扫描只认 `.jsonl` / `.ndjson`，导致大部分历史 codex 会话从库里消失（本机 754 个）。现在透明解压读取，run id 不随压缩变化；压缩过程中两个文件同时存在时只保留明文版本。

[详情 →](docs/releases/v0.0.13.md)

## [0.0.12] — 2026-10-12

### Changed
- **Sidebar 层级与对比度**：低饱和不变，加强层级、局部提高对比度。搜索框改为内嵌深色输入框；provider 筛选改为带底色的胶囊；分组标题改为小号大写分节标记。
- 列表行每行文字用不同亮度档：标题 `--text`/500（14.9:1）、项目与模型名 `--muted`（7.1:1）、分支与统计用新增的 `--meta`（4.7:1，原 3.8:1 低于 AA）；provider 缩写使用身份色。
- 选中态改为蓝色底加左侧 accent 竖条（和事件流一致），行内文字整体提亮一档；hover 底色减弱。
- `tokens.css` 新增 `--text-strong` / `--subtle` / `--meta` / `--selected` / `--field` 和 provider 身份色 `--p-*`。

### Fixed
- 会话行元信息在宽度紧张时折行（`just now`、`5h 41m` 断成两行）；现在只省略模型名，悬停显示全部模型。

[详情 →](docs/releases/v0.0.12.md)

## [0.0.11] — 2026-10-12

### Changed
- **Trace Review 2.0 视觉层**("Quiet Developer Tool")：只改视觉，数据、交互、布局、API 不变。颜色只表达含义（蓝 Model / 琥珀工具 / 绿 Edit·Write / 红错误），用排版代替效果，去掉渐变、胶囊与装饰阴影。
- 样式拆分为 `web/src/styles/` 下 14 个文件，`tokens.css` 统一颜色、字号、圆角；新增 `Icons.tsx` 统一 SVG 图标，替换字符图标。
- Sidebar 改为 Linear 式列表；Header 改为标题 + 上下文行 + 主次两组指标；Timeline 低饱和、轨道很淡，新增 hover 游标线；Filters 改为低对比紧凑工具栏；Event Stream 不再用卡片，改为细分隔线与 hover 底色；状态栏改为 macOS 风格。
- 窄窗口适配（Inspector 打开 / 1280px）：搜索框先收缩，再让滤镜行滚动并在边缘淡出；指标栏可换行，文件名先省略，Files 按钮始终可见。

### Added
- `scripts/visual-snapshot.ts`：视觉回归截图脚本（6 种 UI 状态，可指定视口尺寸）。

[详情 →](docs/releases/v0.0.11.md)

## [0.0.10] — 2026-10-08

### Changed
- **全新应用图标**(分层玻璃堆叠):Dock、启动台、Finder、DMG 与浏览器标签页统一。
- 图标来源从 `package-macos.sh` 内联 SVG + 无头 Chrome 渲染,改为位图资产 `assets/icon-1024.png`(1024px 直通道透明 PNG,按 macOS 图标网格 824px 内容区排布);打包流程少一个外部依赖,`scripts/render-icon.ts` 删除。
- iconset 目录每次打包前先清空,避免残留旧尺寸位图混进 `.icns`。

### Added
- `web/index.html` 的 favicon 与 `apple-touch-icon`(此前浏览器标签页是默认空白图标)。
- `scripts/extract-icon.py`:从 `assets/icon-source.png` 复现抠图(已知背景抠图 —— 逐行背景建模 + B→F 投影求 alpha + 轮廓腐蚀定内部),可逐像素复现提交的图标。

[详情 →](docs/releases/v0.0.10.md)

## [0.0.9] — 2026-09-28

### Fixed
- Session Library 的 provider 筛选芯片写死为三个,v0.0.8 新增的 OpenCode / pi 在列表里存在但不可见;芯片改为动态生成,会话行缩写补齐 `OC` / `PI`。
- 原生窗口内的 ⏻ Quit 按钮从未被隐藏(v0.0.7 引入):隐藏样式曾以裸 CSS 字符串传给 `WKUserScript`,该 API 只接受 JavaScript,语法错误导致静默失效。

### Added
- 原生窗口页脚 "↗ Browser" 按钮:在默认浏览器打开当前视图并保留会话深链。新增 `POST /api/open`,严格校验只允许打开本 server 自己的 URL。

[详情 →](docs/releases/v0.0.9.md)

## [0.0.8] — 2026-09-28

### Added
- **OpenCode provider**(`~/.local/share/opencode/storage`):session / message / part 三层 JSON 存储经投影器折叠成确定性虚拟 JSONL,现有解析 / 缓存 / 搜索 / live tail 管线零改动复用。
- **pi provider**(`~/.pi/agent/sessions`):text / thinking / toolCall 内容块、toolResult 真实时间戳、每条消息 token 用量、compaction 摘要、错误请求呈现为 error 事件。
- Run 视图展示 adapter notes(provider 版本、subagent lineage、collaboration mode)。

[详情 →](docs/releases/v0.0.8.md)

## [0.0.7] — 2026-09-28

### Added
- **macOS 原生应用窗口**:`src/shell/main.swift`(AppKit + WKWebView,~120KB)取代"后台启动器 + 浏览器页面",带 Dock 图标、菜单栏与窗口位置记忆;server 仍是自包含 Node SEA 单文件,零依赖不变。
- File → Open in Browser(⌘B);⌘Q 停掉由应用启动的 server(终端自起的 server 不受影响);server 进程崩溃时弹出重启对话框;日志落盘 `~/Library/Logs/Trace Review/server.log`。

[详情 →](docs/releases/v0.0.7.md)

## [0.0.6] — 2026-09-24

### Fixed
- 点击 Edit / Write 工具行导致整个 run 视图白屏:新版 Claude Code 的 `structuredPatch` 改为裸 hunk 数组(无 `hunks` 包装),`p.hunks.map` 抛 TypeError 卸载整棵组件树。解析器归一化两种格式,PatchView 增加防御。**v0.0.5 的 DMG 受此影响,请使用 v0.0.6。**

[详情 →](docs/releases/v0.0.6.md)

## [0.0.5] — 2026-09-24

### Fixed
- Dock 图标持续弹跳(无窗口后台服务被 macOS 视为"永远在启动中"):改用 `LSUIElement`。
- 图标白框:qlmanage 渲染 SVG 会把透明区域填成不透明白色,改用 headless Chrome 渲染真透明背景。
- 单实例:已运行时再次打开 app 只打开浏览器,不再启动第二个实例。

[详情 →](docs/releases/v0.0.5.md)

## [0.0.4] — 2026-09-24

### Fixed
- 带图片的用户消息被误判为 synthetic:content 为 `[text, image]` 数组时落入兜底分支。数组内容与纯文本现走同一套判定链,带图消息显示 🖼 标记。实测受影响会话从 6 user / 10 synthetic 修正为 11 user / 5 synthetic。

[详情 →](docs/releases/v0.0.4.md)

## [0.0.3] — 2026-09-24

### Fixed
- 图标不符合 macOS 网格规范(画满 1024×1024,应为 824×824 居中),视觉上比系统 app 大一截。
- Retina 屏图标发虚:iconset 的 `@2x` 位图此前直接复制 1x 图,现从 1024px 源图生成全部 10 个真实尺寸。

[详情 →](docs/releases/v0.0.3.md)

## [0.0.2] — 2026-09-23

### Fixed
- Live 会话视口跳动,两个根因:浏览器 scroll anchoring 与虚拟滚动冲突(禁用 `overflow-anchor`);auto-follow 过于激进(SSE batch 300ms 节流 + 显式 follow 状态与 "↓ Follow live" 按钮)。

### Changed
- 图标重做:深色 squircle + 三条 timeline lane 上的渐变上升轨迹。

[详情 →](docs/releases/v0.0.2.md)

## [0.0.1] — 2026-09-23

首个发布。自包含 macOS `.app` + DMG(Node SEA 单文件,无需安装依赖)。

### Added
- Providers:Claude Code、Codex CLI(v0 / v1 / 0.148 三代格式)、通用 `.jsonl` 手动导入。
- Session Library、Trajectory(虚拟滚动)、Request Boundaries、synthetic 识别、Canvas Timeline、Inspector、服务端全文搜索 + 14 个过滤 chip、Files Changed、Live Tail(SSE)。
- 安全基线:trace 内容视为不可信输入 — escape-first Markdown、scheme 受限链接、React-only JSON 渲染、路径穿越防护、仅绑定 `127.0.0.1`。

[详情 →](docs/releases/v0.0.1.md)

[0.1.1]: https://github.com/Picrew/trace_view/releases/tag/v0.1.1
[0.0.12]: https://github.com/Picrew/trace_view/releases/tag/v0.0.12
[0.0.11]: https://github.com/Picrew/trace_view/releases/tag/v0.0.11
[0.0.10]: https://github.com/Picrew/trace_view/releases/tag/v0.0.10
[0.0.9]: https://github.com/Picrew/trace_view/releases/tag/v0.0.9
[0.0.8]: https://github.com/Picrew/trace_view/releases/tag/v0.0.8
[0.0.7]: https://github.com/Picrew/trace_view/releases/tag/v0.0.7
[0.0.6]: https://github.com/Picrew/trace_view/releases/tag/v0.0.6
[0.0.5]: https://github.com/Picrew/trace_view/releases/tag/v0.0.5
[0.0.4]: https://github.com/Picrew/trace_view/releases/tag/v0.0.4
[0.0.3]: https://github.com/Picrew/trace_view/releases/tag/v0.0.3
[0.0.2]: https://github.com/Picrew/trace_view/releases/tag/v0.0.2
[0.0.1]: https://github.com/Picrew/trace_view/releases/tag/v0.0.1
