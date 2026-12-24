# pi-peak-warden

在 Pi 的 `message_end` 接缝清洗助手消息中的脏输出，避免泄漏标签、乱码和复读退化进入会话历史。

零第三方运行时依赖。纯文本/消息检测逻辑放在 `lib/`，Pi 钩子入口放在 `extensions/pi-peak-warden.ts`。

## 功能

- **DSML/控制标签泄漏清洗**：检测助手 `text` 与 `thinking` 内容块中的 DSML 泄漏标记，支持跨内容块拼接检测。从最早泄漏点截断所在文本块，保留干净前缀，并丢弃同消息后续助手正文。尾端仅是合法前缀（例如 `<DS`）时不会误截。
- **非法字符清洗**：删除非法控制字符/替换字符，容忍次数由 `garbledLimit` 控制（默认 `2`）；超过阈值时在越界字符处截断。
- **复读退化清洗**：检测 3 次重复句（单句至少 24 字符）以及 6/8/12-word n-gram 复读；命中时截断到重复命中点之前，保留干净前缀。
- **可见截断标记**：任何截断都会追加固定助手可见标记 `[pi-peak-warden: truncated:<code>]`（`dsml_leak`、`garbled`、`loop`），不会把截断静默伪装成正常完整回复。
- **结束状态分类**：识别 `stop`、`length`、`toolUse`、`aborted`、`error` 等 `stopReason`；对 `silent_stop`（空可见正文但正常 `stop`）、`truncated`（`length` / `max_tokens`）及异常结束分类并记日志。本切片只分类，不改变结束语义，也不续跑。
- **坏工具调用分类**：对结构异常的工具调用做纯函数分类并记日志，不改参数、不删除工具调用。
- **Fail-open 钩子**：只处理 `role === "assistant"` 的消息；user、toolResult、custom 等其他消息原样放行。钩子内部异常时放行原消息并记录单行错误日志；日志写入失败不影响消息放行。
- **幂等且不改写干净消息**：无异常消息原样返回；清洗结果再次运行不再产生变化。

## 安装

npm 发布后：

```bash
pi install npm:@shawn-svan/pi-peak-warden
```

本地目录或 git：

```bash
pi install ./pi-peak-warden
# 或
pi install git:github.com/SHAWNSVAN/pi-peak-warden
```

单次测试：

```bash
pi -e ./extensions/pi-peak-warden.ts
```

扩展入口在 `package.json` 的 `pi.extensions` 中声明。

## 配置

在 Pi agent 目录（设置了 `$PI_CODING_AGENT_DIR` 时使用它，否则为 `~/.pi/agent`）创建 `pi-peak-warden.json`：

```json
{
  "garbledLimit": 2
}
```

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `garbledLimit` | `2` | 可容忍并删除的非法控制/替换字符数量；超过即在越界字符处截断并标记 `garbled`。 |

配置缺失或格式错误时回退默认值。

## 日志

日志以单行 JSONL 写入 `$PI_CODING_AGENT_DIR/pi-peak-warden.jsonl`（默认 `~/.pi/agent/pi-peak-warden.jsonl`）。每条记录至少包含：

- `time` — ISO 时间
- `code` — 主检测码
- `status` — `cleaned`、`logged` 或 `error`

可用时附带 `model`、`provider`；多个检测码时附带 `codes`。日志不包含消息正文、prompt、工具参数或密钥。

日志码：

- 文本清洗：`dsml_leak`、`garbled`、`garbled_removed`、`loop`
- 结束分类：`silent_stop`、`truncated`、`bad_finish`、`finish_aborted`、`finish_error`
- 工具调用分类：`tool_bad_json`、`tool_unknown`、`tool_missing_required`
- 钩子异常：`internal_error`

## 已知边界

- 本切片只处理 `message_end` 的文本/thinking 清洗。
- 不改写工具调用参数、不删除工具调用，也不实现 `turn_end` 续跑。
- 结束状态只分类记日志，不修改 `stopReason` 或消息控制流。
- Pi 在 `message_end` 收到替换消息后，会在持久化和后续工具执行前原地更新最终助手消息。本扩展保留消息 role 与所有原有字段，只修改需要清洗的 text/thinking 内容块与可见标记；工具调用内容块和参数原样保留。
- 截断标记会作为助手正文保留，后续运行不会专门剥离。
- 当前没有日志轮转或 UI 通知。
