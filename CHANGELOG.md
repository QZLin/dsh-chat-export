# Changelog

Notable changes only. Versions follow semantic versioning; this is a DSH
plugin, so a new capability is a minor bump and a fix is a patch.

## 0.5.0 — 2026-11-29

纯文本改成「模型看到什么就导出什么」，逐字原样，不加任何脚手架。

### 破坏性改动

- **`.txt` 不再是带元信息的文字稿，而是一份原样内容转储。** 以前它自带标题与
  分隔线、会话 id、工作目录、模型名、时间、规模统计、用量表，每条还加「用户 /
  助手 / 回合 N」标题、`[工具]` / `[思考]` / `[图片]` 标记，正文整体缩进两格。
  现在这些全部去掉，只留模型看到的内容本身，条与条之间空一行。

  这样它才能干它该干的事：和模型上下文逐字比对、直接再喂回一个上下文、grep
  时不用先剥壳。代价是它自己不再有结构——要**读**会话请用 md / html，`.txt`
  是拿来**搬**的。

### 说明

- `--timestamps` / `--usage` / `--subagents` 对 `.txt` 无效：原样文本里没有放
  时钟、用量表、子会话回合的位置。对话框在选中「纯文本」时会直接说明这一点，
  免得三个开关看上去能动却什么也不做（它们对 md / html 仍然有效）。
- 工具结果超过 `--limit`（默认 4000 字）是在构建文字稿时就截断的，渲染层拿不到
  原文，也不会加「已截断」标记——那也是一种添加。要完整内容请用 `--limit=0`。
- 图片与文件附件不贡献任何文本：`.txt` 装不下它们，写出附件名就成了插件自己在
  说话。

### 修复

- **预览跟着选的格式走。** 预览路由原来无条件按 Markdown 渲染，于是选中「纯文本」
  时，预览里会出现标题、会话 id、模型、时间、规模、用量表——而这些正是 `.txt`
  已经不再包含的东西。看起来像「纯文本还带着元信息」，其实是预览在骗人。现在选
  txt 就预览 txt（`text/plain`，没有头部块），其余格式仍以 Markdown 作为可读替身。

## 0.4.2 — 2026-11-29

`X:\` 这种「盘符根目录」原来写不进去，报的是 `permission denied`。

### 修复

- **盘符根目录改为写入它下面的 `dsh-chat-exports/`。** 根因在宿主的原子写入：
  它每次都先 `mkdir(dirname, { recursive: true })`，而 Node 在 Windows 上对
  **已存在的盘符根目录**也返回 `EPERM`（`mkdir('X:\\')`、`mkdir('C:\\')` 实测都会
  失败，`mkdir('X:\\随便一个子目录')` 正常）。宿主把它映射成 `FS_PERMISSION_DENIED`，
  于是报 `permission denied`——明明那个目录对你是可写的。

  这不是权限问题，所以插件不改权限、也不绕过沙箱：把 `X:\`、`X:/`、
  `\\server\share\` 这类根路径改成 `<根>\dsh-chat-exports`，并在提示里写明
  「已保存到 …（盘符根目录不能直接写，改用了 …）」，不悄悄换地方。
  想自定义就填一个子目录，例如 `X:\导出`，那会原样使用。

## 0.4.1 — 2026-11-29

保存到目录在 Windows 上不能用了两次：一次是路径被拼错，一次是权限被降级。两次都修了。

### 修复

- **`X:\` 这类目录被当成相对路径。** 「绝对路径」的判断只认 `/` 开头，于是
  `X:\` 被拼到会话工作目录后面，变成 `C:\…\X:\dsh-chat-….txt`。现在盘符路径
  （`X:\`、`X:/`）和 UNC 路径（`\\server\share\`）都按绝对路径处理，拼接也用
  Windows 分隔符。
- **保存时没有继承会话自己的权限。** 保存走 HTTP 路由，它不是 agent 调用，所以
  宿主解析策略时拿不到发起导出的会话，落到部署默认的 `workspace-write`——即使
  该会话本身是完全权限，写 X 盘也会被拒。现在保存请求会：
  1. 通过 `ctx.sessions` 找到该会话的实时对象，连同会话一起解析策略；
  2. 再把会话日志里**最后一条 `sandbox/mode` 事件**折叠进请求（宿主的策略服务
     就是这么算的，`effective = 投影状态 ?? 部署默认`）。这一步专门兜住
     「路由不是 agent 调用、投影还没水合」的情况，否则照样会静默降级。

  没有放宽任何权限：折叠的是会话自己记录过的模式，插件既不接受界面传来的模式，
  也不去申请 escalation。
- **沙箱拒绝不再是原始报错。** 以前只会看到 `cannot write "…": file access denied
  under workspace-write mode`，现在会说明：实际生效的是哪个模式、为什么没能用上
  会话的权限（没解析到策略 / 日志里没有模式 / 找不到实时会话 / 宿主仍按更严的判），
  以及两条可行出路（存到会话工作目录内，或改用浏览器下载）。HTTP 状态码也从
  笼统的 500 变成 403 `sandbox-denied`。

### 新增

- **对话框标题上带版本号**，例如 `导出会话文字稿 · dsh-chat-export v0.4.1`，一眼
  能分辨装的是新版还是旧版。版本号只有一个来源，测试会和 `package.json` 比对，
  漂了就会红。
- **「刷新预览」按钮挪到「预览开头」旁边。** 上一版把它放在预览框右上角，结果
  在预览还没打开时根本看不见——等于没有。

## 0.4.0 — 2026-11-28

Plain text becomes the default export, the command gets a new name, the sources
become TypeScript, and three switches in the dialog start working.

### 新增

- **预览可以刷新。** 预览框右上角多一个「刷新预览」：改完开关重新生成，不用先
  「收起预览」再「预览开头」两次。预览用的是**和导出同一套选项**（原来只发了
  `thinking` / `tools` / `scope` 三个），所以它看到的就是导出的样子；开关一改，
  预览标为「已过期」，不会安静地继续描述一份已经不一样的产物。
- **内容开关记住上次状态，并且真的打开时用上。** 九个开关本来就写进
  `localStorage`，但对话框只在「这个会话第一次建条目」时读它——当天先访问过的
  会话再打开，看到的是当时的开关。现在每次打开都按记住的表单铺一遍（目录、
  预览、导入/新建的输入仍按会话保留）。

### 破坏性改动

- **命令 `/export-md` 改名为 `/export-chat`。** 旧名字不再注册：它本来就只是因为
  「默认导出 Markdown」而得名，而默认已经换了。参数语法一字未变。
- **默认导出 `txt`，不再是 `md`。** 不带参数敲 `/export-chat` 或直接点对话框的
  「导出」，产出的是纯文本：任何机器都能打开，不用先选一个渲染器。要 Markdown
  就写 `/export-chat md`（对话框里「纯文本」也排到了格式第一位）。
- **产物里去掉了「由 dsh-chat-export 从 DeepSeek Harness 会话导出」这行署名。**
  Markdown 的引用行、纯文本的分隔行、HTML 的副标题都不再有它；文字稿只讲会话
  本身。（HTML 底栏那句内容说明保留。）
- **改用 pnpm。** 删掉 `package-lock.json`，加 `pnpm-lock.yaml` 和
  `packageManager` 字段；`pnpm-workspace.yaml` 里放 `onlyBuiltDependencies`
  （pnpm 12 不再读 package.json 的 `pnpm` 字段，不写它每次 install 都会因为
  esbuild 的 postinstall 报 `ERR_PNPM_IGNORED_BUILDS`）。
- **源码改为 TypeScript，发布 `dist/`。** `src/` 全是 `.ts`，`tsc` 编译到 `dist/`，
  `main` / `exports` / `files` 指向 `dist`；`pnpm build` 生成，`prepare` 让
  `pnpm install` 和 git 安装都能自动构建。`tsconfig` 打开 `strict`、
  `verbatimModuleSyntax`、`erasableSyntaxOnly`，`moduleDetection` 设为 `legacy`
  —— 浏览器半是没有 import 的经典脚本，`auto` 会把它当模块并补一行 `export {}`，
  那会让 `new Function` 直接语法错误。

### 修复

- **内容开关有三个是死的。** 对话框里的「用户输入」「模型输出」「子会话」看着能拨，
  但两处都没人搬：浏览器端的 `paramsOf` 只发了固定的九个键，宿主端的
  `optionsFromQuery` 也只读这九个，所以这三个开关无论怎么拨都回到默认值。
  现在两边都按「选项全集」走：浏览器端从 `defaultForm()` 的键里派生，
  宿主端逐个 `readBool`，`explicitKeys` 也补齐了。新增三组回归测试盯着这条链路：
  表单发出的每个键必须被宿主读到（`test/client.test.js`、`test/options.test.js`），
  并在真实路由上验证每个开关都改变了产物（`test/host.test.js`、`.preview` 路由同理）。

### 清理

- 删掉迁移时暴露的死代码：未使用的 `HUMAN_SOURCE_KINDS` / `messageIdOf` /
  `callIdsDeclared` / `react` require，以及三个从不读的参数（`buildArtifact` 的
  `state`、`resolveSaveDirectory` 的 `artifact`、`saveArtifact` 的 `ctx`）。
  `tsconfig` 打开 `noUnusedLocals` / `noUnusedParameters`，以后漏网会直接报错。
- README 重写：删掉过时截图与重复叙述，补齐「默认纯文本 / 预览刷新 / 开关记忆」；
  `docs/验收记录.md` 从 446 行历史逐轮流水，改成只讲当前验证面、状态码与还需人工
  看一眼的那一条。

### 兼容性

- Node `>=22`，pnpm 装依赖（`packageManager: pnpm@12`）。
- 命令名和默认格式都变了，这是一次 minor 版本里的破坏性改动；参数语法、
  `/import-session`、路由和界面其余部分不变。

## 0.3.1 — 2026-11-21

A patch release: the composer's input fields and workspace picker work as
intended, and imported subagents can become real child sessions again.

### 修复

- **输入框整格都能点。** 手动新建对话和导入对话框里的文本框之前只有左半边
  响应点击——根因是宿主 `primitives.Input` 画的框比它内部的 `<input>` 宽。
  换成原生 `input` 并让宽度铺满，右半边不再是死区；同时不再依赖那个布局会变的
  宿主组件。
- **工作区下拉认得已有工作区。** 插件之前没声明 `workspaceRegistry` 依赖，
  服务没被注入上下文，下拉永远是空的。现在显式声明并读取，列表用宿主的
  `list()`（`id` / `path` / `title`），和侧栏显示的一致。

### 新增

- **导入的子会话可保留父子关系。** 之前 `planImport` 无条件剥掉
  `parentSession` / `origin` / `delegationDepth`，因为旧的父 id 指向的会话在
  本机不存在时宿主会拒绝。现在保留这份"意图"，但只在 `sessions.get()` 确认
  父会话确实在本机时才写进会话头；父会话不存在就剥掉链接并警告，绝不留悬空
  引用。万一宿主连合法的父头也拒绝，会回退成独立会话再建一次、给出警告，
  不让整次导入失败。`agentPreset` 仍丢弃（本机未必组合得出那个预设）。
- **`/probe-subagent` 诊断命令。** 在内存里试建一对父子会话，直接看宿主接不接受
  带 `parentSession` 的头；不落盘、不进侧栏，用来确认上面的能力是否被宿主支持。

### 兼容性

- 没有破坏性改动。0.3.0 的导出 / 导入 / 手动新建行为不变。
- 父会话链接是"尽力而为"：只有父会话真的在本机、且宿主接受时才建立，其余情况
  一律回退成独立会话——因此同一份子会话日志在不同机器上导入结果可能不同。

## 0.3.0 — 2026-11-14

Three new ways to get a conversation in, and one way to get more out.

### 新增

- **手动新建对话。** 对话框第三个 tab：自己写用户 / 模型消息，每条一张卡片，
  用户的靠左、模型的靠右。模型的消息多一个「思维」框，**在正文上方**（思维发生
  在回答之前，和导出里的渲染顺序一致）。可以上移、下移、删除；底部三个按钮
  「＋ 用户」「＋ 模型」「＋ 一轮」，最后一个一次补一条用户 + 一条模型。填标题、
  选工作区，一键建成真实会话。
- **导入 Chatbox 导出。** 官网的 HTML 导出和 JSON 备份都认。HTML 按
  `chatbox-export-message` 切块、按嵌套深度找闭合标签（消息里带列表、引用、
  表格也不会被截断）；JSON 备份里的 `reasoning` 保留成思考块。
- **导入 DeepSeek 官网导出。** `deepseek_data-*.zip`（`export_format_version: 3`）
  直接导。分支按 `current_message_id` 选，缺失时取 id 最大的消息；片段映射
  `REQUEST` / `RESPONSE` / `THINK` / `TOOL_SEARCH` / `TOOL_OPEN` / `READ_LINK` /
  `FILE`；`CONTENT_FILTER` 的提问和回答一起丢弃；状态不是 `FINISHED` 的该轮以
  错误行结束、提问保留。图片从压缩包读出来存进附件库，成为真图片；非图片落成
  只有名字和大小的卡片。`--session=<id>` 指定会话，`--limit=N` 批量导入。
- **手写文本支持思维链。** `思维：` / `思考：` / `thinking:` 挂到下一条助手消息
  上；连续多个会拼接；标签单独一行、正文写在下面也认；代码块里不会被误判。
- **导出带子会话。** 子代理的对话作为「子会话」章节追加在文末，按 `parentSession`
  做 BFS，带回深度（孙会话带 `↳`）。只跟 `origin: 'subagent'`——fork 也带
  `parentSession`，但它是独立对话。默认开，`--no-subagents` 关掉。

### 改动

- 导入对话框接受 `.html` / `.htm`，描述里列出新增的格式。
- 导出内容区多一个「子会话」开关。
- `.import-zip` 路由新增可选 `session` 字段（DeepSeek 导出选会话用）。
- 新增路由 `POST /api/dsh-chat-export.compose`、`GET /api/dsh-chat-export.workspaces`。

### 兼容性

- 没有破坏性改动。旧的 JSONL / Markdown / Chatbox 导入行为和导出产物不变。
- `subagents` 默认开启，所以同一个会话现在导出的文件会比 0.2.3 长（多出子会话
  附录）。不想要就 `--no-subagents`。

### 已知限制

- 子会话是**附录**，不是原位——父会话日志里只有委派调用，没有子会话 id，硬要对齐
  只能靠猜。
- 子会话只进 Markdown / HTML / ZIP；JSONL 仍是单会话。
- DeepSeek 的搜索 / 抓取写成 `web_search` / `web_fetch` 调用，但结果是文本，不是
  原生搜索卡片（缺 `@deepseek-ai/dsh-tool-web` 的结构化 meta）。
- ~~DeepSeek 导入不插首轮空 system 消息。~~ **0.3.1 更正：** 这条记录不准——
  0.3.0 的代码实际已在首轮插入受保护的空 system 头（宿主加载日志要求如此），
  续聊是否会因此多一轮空 system 消息**仍未专门验证**。

## 0.2.3 — 2026-11-09

- 读取 `run_code` 里提出的问题，每行都有标题，表格按 DSH 样式渲染。

## 0.2.2

- 导出对话框可以从任意边和角拖动调整大小。

## 0.2.1

- ZIP 导入写回图片；提问卡片；对话框宽度可调。

## 0.2.0

- 可回灌的会话日志导出，以及真正的导入（`sessions.create` + `sessionPersistence`
  + `workspace.attachSession`）。
