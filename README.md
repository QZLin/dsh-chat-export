# dsh-chat-export

**DeepSeek Harness 会话可读导出 —— 把任意会话导出成纯文本 / Markdown / HTML / ZIP 文字稿，也能把日志导入回一个真会话。**

官方 `@deepseek-ai/dsh-session-log-export` 给你的是一份原始日志（`session.v3.jsonl.zstd`，多帧 zstd + events v3），能喂工具、不能读。这个插件补上另一半：会话头部的「导出文字稿」按钮和 `/export-chat` 命令，产出带标题、模型、用量、时间戳、思考块、工具调用与结果、代码块、图片的文字稿；外加 `/import-session`，把日志、Chatbox 导出、DeepSeek 官网导出变回能接着聊的真实会话。

[中文](#中文) · [English](#english)

---

## 中文

### 特性

- **两种入口** —— 会话头部图标按钮，或 `/export-chat` 命令；命令行解析出的选项会带进对话框，两边不会打架
- **五种格式，默认纯文本** —— `txt`（**只含模型看到的内容，原样不打码**）、`md`、`html`（单文件、可打印成 PDF）、`zip`（md + html + txt + 图片 + `meta.json`）、`log`（JSONL 原始事件流，可再导入）。不带参数就是 `.txt`：哪台机器都能打开，且内容可以直接拿去比对或再喂给模型
- **真导入** —— `/import-session <文件>` 认 JSONL 日志、ZIP 包、手写文字稿、Chatbox 导出（HTML / JSON）、DeepSeek 官网导出（`deepseek_data-*.zip`）。走宿主的 `sessions.create({ seed })` + 持久化 + `workspace.attachSession`，导入后能继续聊
- **手写对话** —— 对话框第三个 tab：自己写用户 / 模型消息（只有模型的有思维框），一键建成真实会话
- **内容可选** —— 用户输入、模型输出、思维链、系统提示、工具调用、注入内容、时间戳、用量、子会话，九个开关，**开关状态会记住**（下次打开还是上次的样子）
- **导出前可预览，预览可刷新** —— 预览跟着当前开关走；改了开关，预览标为「已过期」并给出「刷新预览」
- **落盘两选一** —— 浏览器下载，或写进指定目录（走官方 `ctx.fs`，受会话沙箱约束；只有文本格式能写盘）
- **没有装饰性图标** —— 产物里只有文字，不把 emoji 塞进你的档案件
- **零运行时依赖 + 全 TypeScript** —— 不 import 任何 `@deepseek-ai/*`，服务全部经 cordis 上下文取；源码 `strict`，`tsc` 编到 `dist/`
- **会话读取有兜底** —— `sessionPersistence` → `sessionQuery` → 直接扫 `session.vN.jsonl.zstd` 的帧边界，官方读取器挂掉时仍能导出

### 安装

```sh
dsh plugin --profile web add dsh-chat-export     # 或 github:DDDMUC/dsh-chat-export
dsh plugin --profile web add link:/绝对路径/dsh-chat-export   # 本地开发
```

装完**重启 `dsh web`**（宿主半要重启；之后只改浏览器半不用）。

开发插件本身：

```sh
pnpm install     # 依赖（pnpm，见 packageManager 字段）
pnpm build       # tsc → dist/（发布的是 dist）
pnpm typecheck   # 只查类型
pnpm test        # 先 build 再跑 vitest
```

### 使用

点会话头部的「导出文字稿」，或敲命令：

```
/export-chat                          # 纯文本，默认选项
/export-chat md                       # 带标记的 Markdown
/export-chat html                     # 自包含 HTML，可打印成 PDF
/export-chat zip --images=embed       # 打包，图片内嵌
/export-chat md --thinking --surface  # 带思考块，只导当前上下文
/export-chat html --save=/tmp/导出    # 直接写进目录
/export-chat log --save=/tmp/导出     # 原始事件流，之后能再导入
/export-chat zip --with-log           # 打包时附带 log.jsonl
```

命令只解析参数，真正的导出在对话框里确认；参数写错会当场报错并给出用法。

| 参数 | 作用 |
| --- | --- |
| `txt` / `text` / `plain` | 纯文本（**默认**） |
| `md` / `markdown` | Markdown |
| `html` | 自包含 HTML |
| `zip` | 打包（md + html + txt + 图片 + `meta.json`） |
| `log` / `jsonl` / `json` | 原始事件流，可再导入 |
| `--input` / `--output` / `--thinking` / `--system` | 用户输入 / 模型输出 / 思维链 / 系统提示（**默认开**） |
| `--tools` | 工具调用与结果（默认关） |
| `--injected` | 注入内容（默认关） |
| `--timestamps` / `--usage` | 时间戳 / 用量统计（默认关） |
| `--subagents` | 子会话附录（**默认开**） |
| `--surface` | 只导当前模型上下文（默认完整日志） |
| `--images=auto\|embed\|assets\|none` | 图片策略；`auto` = 单文件内嵌、ZIP 放 `assets/` |
| `--limit=N` | 单条工具结果字符上限（默认 4000，`0` 不限） |
| `--with-log` | ZIP 里附带 `log.jsonl` |
| `--save[=目录]` | 写进目录；留空则用会话工作目录下的 `dsh-chat-exports/` |

每个开关都可以用 `--no-` 前缀关掉。

### 产物

Markdown（默认关掉工具调用、时间戳、用量）：

```markdown
# AI 写作智能体项目概览

`session-5e6c2afd-…` · `/Users/example/Documents/Default Project`

| 项 | 内容 |
| --- | --- |
| 模型 | `deepseek-official/deepseek-flash` |
| 时间 | 2026-09-21 00:38:16 → 2026-09-21 23:52:12（23h 13m） |
| 规模 | 116 轮 · 989 步 · 用户 89 条 · 助手 908 条 |

---

## 回合 1 · 27.8s

### 用户 · 00:38:25

任务正文……

### 助手 · 00:38:28 · `deepseek-official/deepseek-flash`

正文……
```

纯文本：**只有模型看到的内容本身**，逐字原样，条与条之间空一行。没有标题、会话 id、模型名、时间、统计、回合标题，没有 `[工具]`/`[思考]` 这类标记，也不加缩进——这些都是给人读的脚手架，而 `.txt` 的用途是「模型到底看到了什么」，可以直接 diff 或再喂回一个上下文。代价是它没有结构：要读会话请用 md / html。

需注意两点：`--timestamps` / `--usage` 只影响 md / html（原样文本里没有放时间的位置）；工具结果超过 `--limit`（默认 4000 字）会在构建时就被截断，要完整内容请用 `--limit=0`。

文件名 `dsh-chat-<标题>-<日期>.<扩展名>`；标题里的路径分隔符与控制字符会被中和，中日韩字符保留。

### 导入

```
/import-session /tmp/导出/dsh-chat-xxx.jsonl         # 直接导入
/import-session /tmp/导出/dsh-chat-xxx.jsonl --dry   # 只看会导入什么
/import-session ./chatbox-export.html                # Chatbox HTML 导出
/import-session ./chatbox-backup.json                # Chatbox JSON 备份
/import-session ./deepseek_data-2026.zip             # DeepSeek 官网导出的整包
/import-session ./log.jsonl --cwd=/Users/me/project  # 指定工作目录
/import-session ./log.jsonl --title=导入的历史       # 指定标题
```

导入会剔除机器相关记录（`subagent/descriptor`、`request/header`、`tool/ptc-dispatch*`、`compaction/*` 等），把剩下的 `seq` 重排成从 0 连续，再逐个事件交给宿主校验建会话，最后挂进工作区。**JSONL 可无损回灌**；文字稿与 Chatbox 只留对话文本，工具调用、图片、真实时间都会丢。

### 它是怎么工作的

- 数据全部走官方服务：`sessionPersistence.open(id, 'read')` 读日志（自带多帧 zstd、格式迁移、断尾修复），标题走 `sessionQuery.readTitle`，图片字节走 `attachments.readImage`
- 导出在宿主端做，不在浏览器里：浏览器只有分页窗口，也没有附件字节
- HTTP 走 `ctx.connection.fetch`，挂在 `/api/dsh-chat-export.*`，白拿鉴权与 Host/Origin 围栏
- ZIP 与 Markdown 渲染自研，PDF 交给浏览器打印

### 已知限制

- 「保存到目录」只支持文本格式（md / html / txt / log）；ZIP 请用下载
- **保存遵守会话自己的权限模式。** 写盘走官方 `ctx.fs`：完全权限的会话可以写到任意目录（含 `X:\`、UNC 路径），`workspace-write` 的会话只能写进工作目录。被拒时对话框会说明实际生效的模式、为什么没用上会话权限，以及可行出路；插件不会绕过沙箱，也不会替你申请提权
- **盘符根目录会落到它下面的 `dsh-chat-exports/`。** 宿主的原子写入要先 `mkdir` 目标目录，而 Node 在 Windows 上对已存在的盘符根目录也返回 `EPERM`，所以 `X:\` 不能直接放文件；填 `X:\导出` 这类子目录则原样使用。换成子目录时提示会写明实际路径
- JSONL 单独导入不搬图片二进制（引用还在，跨机可能失效）；ZIP 导入会把 `assets/` 写回附件库并重连引用
- 文字稿导入是有损的；要无损请导 `log`
- 子会话作为附录追加在文末，不嵌在触发它的工具调用旁边（父日志里没有子会话 id，硬对齐只能靠猜）
- 用量只有 token，没有费用字段
- 导入与新建的会话不带 `agentPreset`（原预设在本机可能不存在），落回 profile 默认预设

### 兼容性

DSH `>=0.1.6-alpha.2` · Node `>=22`（用到 `node:zlib` 的 Zstandard）· pnpm

MIT © 2026 DDDMUC

---

## English

**Readable DeepSeek Harness transcripts — export any Session as plain text, Markdown, HTML, or a ZIP bundle, and turn a log back into a real, continuable Session.**

The official `@deepseek-ai/dsh-session-log-export` hands you a raw log (`session.v3.jsonl.zstd`: multi-frame zstd, events v3) — fine for tools, unreadable for humans. This plugin renders the same log as a transcript you can actually read, and imports logs back into real sessions.

### Features

- **Two entry points** — the Session header button, or the `/export-chat` command; a typed line presets the dialog, so the two cannot disagree
- **Five formats, plain text by default** — `txt` (**only what the model saw, verbatim**), `md`, `html` (one file, printable to PDF), `zip` (md + html + txt + images + `meta.json`), `log` (JSONL, replayable). No format given means a `.txt` that opens anywhere and can be diffed against, or fed back into, a model context
- **Real import** — `/import-session <file>` accepts a JSONL log, a ZIP bundle, a hand-written transcript, a Chatbox export (HTML / JSON), or a DeepSeek chat export. Imported sessions are seeded through the host, persisted, and attached to a workspace, so you can keep talking in them
- **Write a dialogue by hand** — the dialog's third tab, with reasoning on the model's side only
- **Content switches** — user input, model output, reasoning, system prompt, tool calls, injected context, timestamps, usage, sub-agents. **They are remembered** for the next open
- **Preview before exporting, and refresh it** — the preview follows the same switches; change one and it is marked out of date with a refresh button
- **Two outputs** — browser download, or a write into a directory through the host filesystem (text formats only; the host has no binary write)
- **No decorative icons**, bilingual UI (zh / en), **zero runtime dependencies**, and **all TypeScript** (`strict`, `tsc` → `dist/`)

### Install

```sh
dsh plugin --profile web add dsh-chat-export
```

Restart `dsh web` afterwards. Working on the plugin: `pnpm install`, `pnpm build`, `pnpm typecheck`, `pnpm test`.

### Usage

```
/export-chat                         # plain text with the defaults
/export-chat md                      # Markdown
/export-chat html                    # self-contained HTML, printable to PDF
/export-chat zip --images=embed      # bundle, images embedded
/export-chat md --thinking --surface # reasoning on, current context only
/export-chat html --save=/tmp/out    # write straight into a directory
/export-chat log --save=/tmp/out     # raw event stream, replayable later
```

Flags: `--input`, `--output`, `--thinking`, `--tools`, `--system`, `--injected`, `--timestamps`, `--usage`, `--subagents`, `--surface`, `--images=auto|embed|assets|none`, `--limit=N`, `--with-log`, `--save[=dir]` — each switch also takes a `--no-` prefix.

### Import

```
/import-session ./dsh-chat-xxx.jsonl              # import it
/import-session ./dsh-chat-xxx.jsonl --dry        # show the plan, write nothing
/import-session ./chatbox-export.html             # a Chatbox HTML export
/import-session ./deepseek_data-2026.zip          # a DeepSeek chat export
/import-session ./log.jsonl --cwd=/Users/me/proj  # choose the working directory
```

A JSONL log round-trips without loss. A transcript or Chatbox export keeps only the conversation text: tool calls, images, and real timestamps are gone.

### How it works

Everything is read through the official services (`sessionPersistence`, `sessionQuery`, `attachments`), resolved from the cordis context at call time, and exports are produced **on the host** — the browser only holds a paged window of the log. Routes live under `/api/dsh-chat-export.*` through `ctx.connection.fetch`, so they inherit the connection service's authentication and host/origin fence.

### Known limitations

- Saving to a directory supports text formats only; download the ZIP instead
- **A save obeys the session's own sandbox mode.** The write goes through the official `ctx.fs`: a fully-permissioned session can save anywhere (`X:\`, UNC paths), while a `workspace-write` session is limited to its workspace. When it is refused, the dialog says which mode actually applied, why the session's permissions could not be used, and what to do instead — the plugin never routes around the sandbox or asks for you
- **A drive root lands in `<root>\dsh-chat-exports\`.** The host's atomic write runs `mkdir` on the target directory first, and Node returns `EPERM` on Windows even for an existing drive root, so `X:\` cannot hold the file itself; a subdirectory such as `X:\exports` is used exactly as typed, and the toast names the path that was actually used
- A JSONL-only import does not move image bytes (references survive; they may not resolve on another machine). A ZIP import writes `assets/` back into the attachment store
- Transcript import is lossy — use the `log` format for a lossless round trip
- Sub-sessions are an appendix at the end of the document, not inline at the call that spawned them
- Usage is token counts only; the log carries no cost field
- Neither imports nor composed sessions carry `agentPreset`; they land on the profile's default preset

### Compatibility

DSH `>=0.1.6-alpha.2` · Node `>=22` · pnpm

MIT © 2026 DDDMUC
