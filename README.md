# think-filter

**爆思考修复代理：把上游模型"漏进正文"的思考与工具调用文字，清洗/还原成标准 OpenAI 结构化输出。**

一个零依赖（仅 Node.js 内置模块）的 OpenAI 兼容反向代理。专治两类大模型（尤其是 DeepSeek 系与部分中转站）的"爆浆"问题：

1. **爆思考**：模型把内心思考写在正文里（`<thinking>`、````xml <thinking>`、`<summary>`、`<推理过程>`…应有尽有）
2. **爆工具调用文字**：模型把工具调用"写成了正文"（JSON、XML、DSML、`<invoke>`…五花八门），而不是结构化 `tool_calls`

代理在中间做翻译：正文侧的思考块移入 `reasoning_content`，调用文字还原成结构化 `tool_calls`，下游（DSH、new-api、OpenAI SDK 等）拿到的是干净、标准的响应。

---

## 特性

### 🧠 思考块隔离（reasoning 通道）

支持识别并搬运的思考定界符形态：

| 形态 | 例子 |
|---|---|
| 西文标签 | `<thinking>` `<reasoning>` `<analysis>` `<scratchpad>` …（30+ 名字；`summary` 改为通过 `EXTRA_THINK_TAGS=summary` 按需开启） |
| 中文标签 | `<思考>` `<推理过程>` `<思维链>` `<深度思考>` `<内心独白>` … |
| 命名空间 | `<antml:thinking>` `<ds:thinking>` `<internal:reasoning>` |
| 代码围栏 | ```` ```thinking … ``` ```` |
| 中文方括号 | `[思考]` `【推理过程】` `【推理】` `［思考］`（支持 `【/思考】` 与 `【思考结束】` 等闭合形式） |
| 全角尖括号 | `＜think＞…＜/think＞`（仅对已识别思考标签局部归一化，不误改正常 `a＜b` 文本） |
| **代码块里藏思考** | ```` ```xml\n<thinking>…</thinking>\n``` ```` 也能识别并提取 |
| reasoning 通道清洗 | 上游把 `<thinking>` 直接放进 `reasoning_content` 时，剥掉标签壳 |

### 🛠 工具调用文字还原（tool_calls）

正文里出现的调用文字会被还原成结构化 `tool_calls`（chat completions 与 responses 双链路），支持的书写形态：

| 形态 | 例子 |
|---|---|
| 围栏 JSON | ```` ```json {"name":"bash","arguments":{…}} ``` ```` |
| 裸 JSON | `{"name":"bash","arguments":{"command":"ls"}}` |
| DSML | `<\|DSML\|invoke name="bash"><\|DSML\|parameter name="command">ls</\|…>` |
| XML | `<invoke name="bash"> <parameter name="command">ls</parameter> </invoke>` |
| function_call | `<function_call><name>bash</name><arguments>{…}</arguments></function_call>` |
| to=functions | `to=functions.bash {…}` |
| 中文变体 | `<调用> <参数>…` |

**脏形态容忍**：

- 嵌套 `arguments` 自动解包：`{"arguments":{"command":"ls"}}` → `{"command":"ls"}`
- 全角标签归一化：`＜DSML｜parameter＞` → `<DSML|parameter>`
- 孤岛开/闭标签剥离、前缀不对称配对
- 混搭标签（西文+中文+全角乱炖）也能还原

### 🔁 上游重试（对齐知名 agent 框架的重试策略）

- 指数退避 + 抖动：`500ms → 1s → 2s → 4s → 8s`（可配），最多 5 次
- 可重试分类：`RATE_LIMIT / SERVER / TIMEOUT / TRANSPORT / EMPTY_RESPONSE`
- 尊重 `Retry-After` / `Retry-After-Ms` / `x-should-retry`，超过上限自动放弃
- 配额/余额/内容审核类错误**不**重试
- **SSE 流内重试**：已开始吐流但尚未吐出正文/工具调用时失败（如 `reasoning without an answer`）→ 在代理内部重新请求，下游无感知

### 🛡 其它

- **退化循环闸门**：检测到同一片段无限重复（模型故障，实测单次吐过 1MB+），主动收尾
- **历史归一化**：非上游签发的 `tool_call_id` 自动展平（默认探测模式：先原样发，400 才展平）
- **优雅关闭**：SIGTERM 时等在途流结束（默认 60s）再退出，部署重启不断流
- **4xx/5xx 透传留痕**：默认打印错误体摘要，方便排查上游拒绝原因
- 兼容 `/v1/chat/completions` 与 `/v1/responses` 两条链路
- 零第三方依赖，`node proxy2.js` 直接跑

---

## 快速开始

```bash
# 1. 准备环境变量
cp env.example env
$EDITOR env          # 填 UPSTREAM_BASE / UPSTREAM_KEY / AUTH_TOKEN

# 2. 启动
node proxy2.js

# 3. 自检
./test.sh            # 全部离线回归（不出网）
curl http://127.0.0.1:8798/health
```

下游接入地址：`http://127.0.0.1:8798/v1`（OpenAI 兼容）。

### 测试

```bash
./test.sh
```

包含：12+ 项专项回归（思考标签×各类变体、工具调用×各书写形态、嵌套解包、退化闸门、重试分类、代码块藏思考、reasoning 清洗…）、59 条 chat 回放、9 条 responses 回放，全部离线（不出网）。

---

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `HOST` | `127.0.0.1` | 监听地址 |
| `PORT` | `8798` | 监听端口 |
| `UPSTREAM_BASE` | `https://api.example.com/v1` | 上游 OpenAI 兼容端点 |
| `UPSTREAM_KEY` | 空 | 上游 Bearer key |
| `AUTH_TOKEN` | 空 | 本代理鉴权 token（设了则下游必须带） |
| `MAX_BODY` | `67108864` | 请求体上限（字节） |
| `REQ_TIMEOUT` | `600000` | 上游请求超时（毫秒） |
| `UNCLOSED` | `reasoning` | 未闭合思考块归属：`reasoning` / `content`（`content` 模式带 64KB 安全缓冲，超限转回 `reasoning` 防 OOM） |
| `TOOLTEXT` | `on` | 工具调用文字还原开关 |
| `FLATTEN_TOOL_IDS` | `on` | 允许把非上游 tool id 展平成文本（400 兜底用） |
| `PRE_FLATTEN` | `off` | 请求前就展平（旧行为）。默认关：先原样发，上游 400 再展平 |
| `RETRY_FLATTEN` | `on` | 上游 400 时强制展平重试一次（内容审核类 400 自动跳过） |
| `EXTRA_THINK_TAGS` | 空 | 追加思考标签名（逗号分隔，仅允许字母/数字/`_`/`-`/中文）。高误伤通用词（`summary,analysis,assessment,evaluation,critique,analysis_summary,分析,评估,反思,思路`）已移出默认集合，可按需通过本变量开启 |
| `REPEAT_GUARD` | `on` | 退化循环闸门 |
| `REPEAT_MAX` | `24` | 同一 64 字节片段重复多少次判为退化 |
| `MAX_OUTPUT_BYTES` | `8388608` | 单响应输出上限，超了收尾 |
| `RETRY_POLICY` | `on` | 统一重试开关 |
| `RETRY_MAX` | `5` | 最大重试次数 |
| `RETRY_INITIAL_MS` | `500` | 首次退避（指数翻倍） |
| `RETRY_MAX_MS` | `10000` | 单次等待上限（`Retry-After` 超限则放弃重试） |
| `RETRY_JITTER` | `0.1` | 退避抖动比例 ±10% |
| `RETRY_EXTRA_PATTERNS` | 空 | 追加"可重试错误文案"正则，逗号分隔 |
| `SSE_RETRY` | `3` | SSE 流内失败（思考无正文/提前断流）的内部重试次数 |
| `TOOL_RESULT_MAX` | `6000` | 工具结果展平为文本的最大字符数（防模型把大段结果抄进思考） |
| `SHUTDOWN_TIMEOUT_MS` | `60000` | 优雅关闭等待在途请求上限 |
| `LOG_DIR` | 空 | 填目录则落盘请求/响应样本（诊断用） |
| `LOG_FORMAT` | `json` | 日志格式：`json`（单行结构化含 `req_id`） / `text` |
| `TAP_MAX_PENDING` | `64` | `LOG_DIR` 异步写盘队列上限（超限丢弃并计入 `tapDropped`） |
| `MAX_UNCLOSED_BUF` | `65536` | `UNCLOSED=content` 模式下未闭合思考缓冲上限（字符） |
| `CB_ENABLED` | `on` | 上游轻量熔断器开关 |
| `CB_THRESHOLD` | `10` | 连续失败触发熔断的阈值 |
| `CB_RESET_MS` | `30000` | 熔断打开后进入半开探测的冷却时间（ms） |

---

## 两条链路

| 链路 | 思考块 | 工具调用文字 |
|---|---|---|
| `/v1/chat/completions` | 定界符 → `reasoning_content` | → 结构化 `tool_calls` |
| `/v1/responses` | 定界符 → `response.reasoning_text.delta`（或 summary 方言） | → `function_call` 事件组 |

---

## 工作原理简图

```
下游 (OpenAI SDK / DSH / new-api)
   │  请求: messages / input (+tools)
   ▼
think-filter
   ├─ 请求侧: 历史归一化（探测模式展平）、responses 工具 schema 扁平化
   ├─ 上游: 重试策略（指数退避 ×5 / Retry-After / 流内重试）
   └─ 响应侧:
       ├─ ThinkSplitter   思考定界符 → reasoning 通道
       ├─ ToolGate/extractAll   调用文字 → 结构化 tool_calls
       ├─ 参数解包/全角归一化/孤岛标签剥离
       └─ 退化循环闸门 / 输出上限
   ▼
上游 (任意 OpenAI 兼容端点, 如 deepseek 中转)
```

---

## 文件结构

```
proxy2.js              主程序（v2）
lib/
  sanitize.js          ThinkSplitter：思考定界符状态机
  tooltext.js          ToolGate/extractAll：调用文字还原、脏形态清洗
  transform.js         响应侧转换（chat 链路）
  responses.js         /v1/responses 事件级转换
  history.js           请求侧历史归一化
  retry.js             重试策略（分类/退避）
  guard.js             退化循环闸门
selftest.js            chat 链路回归
selftest_responses.js  responses 链路回归
selftest_retry.js      重试策略单测
selftest_fixes.js      P0/P1/P2 修复与边界回归单测（零外部 fixture 依赖）
selftest_perf.js       性能/长连接/解压/熔断/可观测性单测
test.sh                一键测试
env.example            环境变量模板
```

---

## 已知边界

- **已向客户端吐出正文/工具调用后**的上游断流：无法透明重试（重试会重复内容），只下发 `STREAM_CLOSED` 错误块，由下游自行处理
- `reasoning` 通道默认只清洗"思考标签壳 + 调用结构标签壳"，模型思考内容本身原样保留
- 展平（`PRE_FLATTEN=on`）后历史会包含 `[工具结果]` 文本，长会话会膨胀上下文；默认探测模式无此问题

---

## 接入 AstrBot（独立反向代理模式）

本项目保持为零依赖 Node.js 独立反向代理，无需转为 AstrBot 插件：

1. 启动 `node proxy2.js`（可设置 `AUTH_TOKEN`、`UPSTREAM_BASE`、`UPSTREAM_KEY`）。
2. 在 AstrBot 后台的 **服务提供商 → 自定义 OpenAI 兼容接口** 中：
   - **API Base URL** 填写 `http://127.0.0.1:8798/v1`（或你的内网/隧道地址）
   - **API Key** 填写本代理的 `AUTH_TOKEN`（若未设置 `AUTH_TOKEN` 可填任意非空占位符；若未设置 `UPSTREAM_KEY` 且设置了 `AUTH_TOKEN`，代理会自动剥离 `AUTH_TOKEN`，避免泄露给上游）
3. 隧道部署脚本 `setup-named-tunnel.sh` 需通过环境变量传入 `CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_ZONE_ID` 与 `TUNNEL_DOMAIN`。

## 近期修复摘要

- **安全与数据完整性（P0）**：`AUTH_TOKEN` 改用 `crypto.timingSafeEqual` 校验且不再泄露给上游；多模态 `content` 数组在 `transformMessage` 与 `normalizeMessages` 中完整保留 `image_url` 等非文本分片；`ChoiceState` 杜绝上游与合成 `tool_calls` 的 `index` 冲突；`ResponsesSession.pendingFc` 升级为 `Map` 支持并发/交错 `function_call`。
- **解析与配置（P1）**：`ThinkSplitter` 真正启用 `openTags` 栈处理嵌套与异名闭标签、保留行内未配对闭标签、修复 `codeBlockThink` 对后续代码块的影响并对齐流式/非流式行为；补齐中文方括号 `【推理过程】`/`【思维链】`/`【深度思考】`；支持 64KB 有界缓冲的 `UNCLOSED=content`；数值型环境变量统一做正整数合法性校验。
- **性能与工程卫生（P2）**：`tooltext.js` 修复 `isPotentialPrefix` 大小写与重复判断，并为全文正则加长度保护；`proxy2.js` 的 `tap()` 改为异步写入、`transformResponseWithMeta()` 替代双重 `JSON.stringify`、补齐 `st.end()` 工具调用统计；`guard.js` 对齐 UTF-8 字节计数；清理脚本硬编码路径与 Cloudflare ID；新增 `selftest_fixes.js`。

---

## 作者

**jujg12123**

## License

MIT