# pi-peak-warden

[English](README.md) | 简体中文

零外部运行时依赖的 Pi 扩展：在 `message_end` 清洗助手消息中泄漏的 DSML/控制标签与乱码字符，观察复读退化（可选硬截断），并在 `turn_end` 对“末尾 DSML 泄漏且零工具调用”的已完成回合发起一次中性续跑救援。

## 功能

- **DSML/控制标签泄漏清洗。** 检测助手 `text` 与 `thinking` 内容块中的 DSML 泄漏标记，支持跨内容块拼接检测。只把完整协议标签视为泄漏；合法提及、比较式、引号内文本与代码块不参与检测。从最早泄漏点截断所在文本块，保留干净前缀，并丢弃同消息后续助手正文。尾端仅是合法前缀（例如 `<DS`）时不会误截。
- **非法字符清洗。** 删除非法控制字符/替换字符，容忍次数由 `garbledLimit` 控制（默认 `2`）；超过阈值时在越界字符处截断。
- **复读退化检测。** 检测 3 次重复句（单句至少 24 字符）以及 6/8/12-word n-gram 复读。默认（`loopMode: "observe"`）只记录 `loop` 日志码，不改消息、不丢内容；仅显式 `loopMode: "truncate"` 时才从最早命中点截断并保留干净前缀。
- **可见截断标记。** 任何截断都会追加固定助手可见标记 `[pi-peak-warden: truncated:<code>]`（`dsml_leak`、`garbled`，以及 truncate 模式下的 `loop`），不会把截断静默伪装成正常完整回复。
- **结束状态分类。** 识别 `stop`、`length`、`toolUse`、`aborted`、`error` 等 `stopReason`；对 `silent_stop`（无可见正文且无工具调用的正常 `stop`）、`truncated`（`length` / `max_tokens`）及异常结束分类并记日志。`stop` 携带合法工具调用属正常结束，不判 `bad_finish`；`toolUse` 但无工具调用仍判 `bad_finish`。只分类和记日志，不改变结束语义。
- **坏工具调用分类。** 对结构异常的工具调用做纯函数分类并记日志，不改参数、不删除工具调用。
- **回合结束 DSML 续跑救援。** 在 `turn_end` 中，当已完成的助手回合零工具调用且消息末尾确认是 DSML 泄漏标记（原始 DSML 标签或 `[pi-peak-warden: truncated:dsml_leak]` 标记）时，扩展提议追加一条隐藏的 `custom_message` 并设置 `continue: true`，请求继续下一步。它只作为未覆盖路由的保险，不治历史污染。正文中间标记、末尾引用或合法文本、空回合、有工具调用、取消/中止、错误以及 `length`/`max_tokens` 截断一律不触发。连续救援次数受 `maxRescueAttempts` 限制（默认 `3`；`0` 关闭发送，仅记录检测）。
- **用户输入退避。** 扩展监听 Pi 的 `input` 事件以及 `turn_end` 时的待处理队列；用户打字或已有排队输入时退避，不续跑。
- **Fail-open 钩子。** `message_end` 只处理 `role === "assistant"` 的消息；user、toolResult、custom 等其他消息原样放行。钩子内部异常时放行原消息并记录单行错误日志；日志写入失败不影响消息放行或回合结束。
- **幂等且不破坏消息。** 干净的 `message_end` 消息原样返回，清洗结果再次运行不再产生变化。回合结束救援只追加边界提议，不改写已持久化的助手消息或 `stopReason`。

## 安装

从 npm 安装：

```bash
pi install npm:@shawn-svan/pi-peak-warden
```

或从 GitHub 安装：

```bash
pi install git:github.com/SHAWNSVAN/pi-peak-warden
```

或从本地 checkout 安装：

```bash
pi install .
```

只使用其中一个来源。安装后对已打开的会话执行 `/reload`，或重启 Pi。

## 要求

- Pi coding agent，使用 `@earendil-works/pi-coding-agent >=0.87.1`。
- 测试命令需要支持 `--experimental-strip-types` 的 Node.js。扩展本身除 Pi 外没有外部运行时依赖。

## 配置

在 Pi agent 目录（设置了 `$PI_CODING_AGENT_DIR` 时使用它，否则为 `~/.pi/agent`）创建 `pi-peak-warden.json`：

```json
{
  "garbledLimit": 2,
  "loopMode": "observe",
  "maxRescueAttempts": 3,
  "continuationText": "请继续下一步。"
}
```

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `garbledLimit` | `2` | 可容忍并删除的非法控制/替换字符数量；超过即在越界字符处截断并标记 `garbled`。 |
| `loopMode` | `observe` | `observe` 只记录 `loop`，不改消息也不丢弃内容；仅显式 `truncate` 才从最早复读命中点硬截断并追加 `loop` 标记。由于 Pi 会在 `message_end` 原地更新最终助手消息，截断会改写已持久化历史；除非确需截断，保持 `observe`。非法值回退为 `observe`。 |
| `maxRescueAttempts` | `3` | 同一会话连续 `turn_end` 救援尝试上限；达到上限后记录 `give_up` 且不再发送。`0` 关闭续跑发送，仅记录检测。出现工具调用、正常推进或用户新消息后重置。 |
| `continuationText` | `请继续下一步。` | 触发救援时以隐藏扩展消息发送的中性、简短续跑句。实际发送内容前会加上 `[AGENT-DISPATCH]` 机器溯源标记。 |

配置缺失或格式错误时回退默认值。

## 日志

日志以单行 JSONL 写入 `$PI_CODING_AGENT_DIR/pi-peak-warden.jsonl`（默认 `~/.pi/agent/pi-peak-warden.jsonl`）。`message_end` 记录至少包含：

- `time` — ISO 时间
- `code` — 主检测码
- `status` — `cleaned`、`logged` 或 `error`

回合结束救援记录至少包含 `kind`（`turn_end_rescue`、`give_up` 或 `error`）、`code`、`attempt`、`status`（`sent`、`disabled`、`exhausted` 或 `error`），并在可用时包含 `model` / `provider`。其他记录在多检测码时附带 `codes`。日志不包含消息正文、续跑句、prompt、工具参数或密钥。

日志码：

- 文本清洗：`dsml_leak`、`garbled`、`garbled_removed`、`loop`
- 结束分类：`silent_stop`、`truncated`、`bad_finish`、`finish_aborted`、`finish_error`
- 工具调用分类：`tool_bad_json`、`tool_unknown`、`tool_missing_required`
- 回合结束救援：`dsml_leak`（`turn_end_rescue` / `give_up`）、`internal_error`（`error`）
- 钩子异常：`internal_error`

## 已知边界

- `message_end` 清洗只处理文本/thinking；回合结束救援只处理双条件 DSML 泄漏（已完成回合末尾 DSML 标记且零工具调用）。
- 回合结束救援使用 Pi 的 `turn_end` 边界提议：追加扩展编写的 `custom_message` 并设置 `continue: true`。它不改写已持久化的助手消息、`stopReason` 或更早的历史消息。
- 用户打字通过 Pi 的 `input` 事件（含流式期间的 `steer` / `followUp`）以及 `turn_end` 时的待处理队列观测；中止通过回合结果、`stopReason` 与中止信号观测。不完全发出这些信号的主机没有可观测的打字面。
- 结束状态只分类记日志，不修改 `stopReason` 或消息控制流。
- Pi 在 `message_end` 收到替换消息后，会在持久化和后续工具执行前原地更新最终助手消息。由于该原地更新会改写持久化历史，复读默认采用只记日志的 `observe` 模式。需要截断时，本扩展保留消息 role 与所有原有字段，只修改需要清洗的 text/thinking 内容块与可见标记；工具调用内容块和参数原样保留。
- 截断标记会作为助手正文保留，后续运行不会专门剥离。
- 当前没有日志轮转或 UI 通知。

## 开发

运行测试套件：

```bash
npm test
```

测试使用临时 agent 目录，不会修改真实的 `~/.pi/agent` 配置。

## 许可证

MIT + NO CLAUDE License (MITNC-1.0)。
