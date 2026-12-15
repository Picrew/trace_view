# Harbor 离线导入指南

在 Trace Review 左侧会话库点击 **Harbor Import**。如果已经有离线轨迹，点 Harbor 数量旁边的 **Import**。

## 我该选哪个文件？

| 你手上的数据 | 选择的文件与可试用样例 | 打开文件后应看到的内容 |
|---|---|---|
| 一个 Harbor trial 的运行目录 | [agent/trajectory.json](agent/trajectory.json) | `steps` 数组按顺序保存用户任务、代理回复、工具调用和观察结果 |
| 导出的原生对话 | [trajectory.native.json](trajectory.native.json) | `messages` 数组中有 `role` 和 `content` |
| 多条研究 rollout | [rollouts.jsonl](rollouts.jsonl) | 一行一个 JSON 对象，每条可包含 `prompt` 和 `completion` 两个消息数组，以及可选的 `reward` |

只有分数的 `result.json` 或只列出文件路径的索引缺少对话正文。在对应 trial 目录下展开 `agent`，选其中的 `trajectory.json`。应用不会根据索引自动读取其他文件。

## 第一次试用

1. 点说明面板里的文件名切换预览，点 **Copy example** 复制示例。可以用纯文本编辑器保存为对应的 `.json` 或 `.jsonl` 文件。
2. 点底部 **Import files…**，选一个或多个文件，也可以直接拖入面板。示例只用于对照，JSON 和 JSONL 可以混选。
3. 导入后会自动打开第一条新增轨迹。三个示例一起导入会得到四条轨迹，其中 JSONL 的两行各是一条。重复导入会提示已存在，损坏的 JSONL 行会提示行号。

## 自己导出数据

- **JSON** 可以是一条轨迹，也可以是装有多条轨迹的数组或带 `trajectories` 数组的对象。单条轨迹可以包在 `trajectory` 字段中。
- **JSONL** 批量导出时建议一行一条完整轨迹。行与行之间用换行符分隔，无需逗号和外层数组。面板里的长行会自动折行，左边的行号对应文件里的实际记录。
- 若 JSONL 是逐步记录的 ATIF 步骤，连续步骤会合为一条轨迹，`step_id` 回到 1 时另起一条。内嵌的 `subagent_trajectories` 会单独列出。

副本保存在本机 `~/.trace-review/harbor/`。点 **Harbor** 筛选后，可用 **Remove copies…** 移除当前副本或筛选结果。原文件保持不变。批量路径接口和单条大小限制见[项目说明](../../README.md#离线导入-harbor)。
