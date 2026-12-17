# 提示词预设管理与本机 Antigravity CLI 接入架构设计

更新于 2026-12-17 · 适用分支基线：`feat/observatory-ui`

本期仅交付第 3 节的提示词预设管理。第 4 节为待验证的后续设计，当前版本不安装、不探测、不启动 `agy`。

1. **提示词预设管理与一键切换**：将单一全局 `task_prompt` 升级为多预设提示词库，支持首页控制栏即时切换、设置面板增删改查、内置默认提示词重置保护，以及生成记录与作品详情的提示词溯源。
2. **本机 Google Antigravity CLI（`agy`）接入（暂缓）**：在现有本机 Codex CLI 与 OpenAI 兼容 API 节点之外，新增 `protocol = 'agy'` 本机无头沙盒执行器，支持独立 Google OAuth 登录态探测、模型目录强度后缀归一化、双 CLI 账号同步协调、同循环组跨 CLI 混排对比，以及独立用量账本多源记账。

---

## 1. 现状基线与治理硬约束

### 1.1 仓库治理与文件行数棘轮

设计严格遵循 [`../AGENTS.md`](../AGENTS.md)、[`../DESIGN.md`](../DESIGN.md) 与 [`../tests/test_repo_governance.py`](../tests/test_repo_governance.py) 的门禁约束：

- **零第三方运行依赖**：后端仅使用 Python 3.11+ 标准库与 `sqlite3`（[`../app/requirements.txt`](../app/requirements.txt) 保持零外部依赖），前端保持原生 HTML / CSS / JS 单页工作区架构。
- **代码文件行数棘轮（以下行数为开发前基线）**：新增常规代码文件不得超过 **500 行**；存量大文件受 `LEGACY_LINE_RATCHET` 锁定只降不增：
  - [`../app/server.py`](../app/server.py)：当前 2,520 行（上限 `2,566` 行，余量仅 46 行）——**禁止在 `server.py` 内堆砌新业务逻辑**，新能力须拆分为独立单职责模块，并在接线时顺带下沉旧校验逻辑以收敛行数。
  - [`../app/web/app.js`](../app/web/app.js)：当前 697 行（上限 `753` 行）——前端提示词预设状态与交互须独立拆入 `app/web/prompts.js`。
  - [`../app/web/admin.js`](../app/web/admin.js)：当前 359 行（上限 `661` 行）——仅做双 CLI 账号同步状态衔接与面板挂载。
- **六处白名单与构建同步清单**：仓库启用 `/*` 全拦截白名单，后续落地新增代码文件时，按阶段核对以下六处配置。本期仅加入 `prompt_store.py`、`prompts.js` 和相关测试，禁止提前引用未交付模块。
  1. [`../.gitignore`](../.gitignore)：放行 `!/app/prompt_store.py`、`!/app/agy_runner.py`、`!/app/web/prompts.js` 及新增测试文件（`tests/` 已整目录放行）。
  2. [`../Dockerfile`](../Dockerfile)：根镜像构建 `COPY` 列表补入 `app/prompt_store.py` 与 `app/agy_runner.py`。
  3. [`../app/.dockerignore`](../app/.dockerignore) 与 [`../app/Dockerfile`](../app/Dockerfile)：子构建上下文白名单补入 `!prompt_store.py`、`!agy_runner.py` 并同步 `COPY` 指令。
  4. [`../app/PelicanWatch.spec`](../app/PelicanWatch.spec)：核对 PyInstaller 单文件构建（`pathex` 自动追踪静态导入，`web/` 已由 `datas` 整目录归档）。
  5. [`../app/server.py`](../app/server.py)：`Handler.do_GET` 静态资源字典注册 `"/prompts.js": "prompts.js"`。
  6. [`../app/web/index.html`](../app/web/index.html)：按依赖顺序引入 `<script defer src="/prompts.js"></script>`。

### 1.2 本机 Antigravity CLI（`agy v1.5.32`）接口特征

基于 Windows 本机无头非 TTY 环境对 `agy.exe`（`1.5.32`）的实测，关键协议特征如下：

| 能力维度 | 实测命令 / 参数 | 输出格式与行为约束 |
| --- | --- | --- |
| 默认安装路径 | `%LOCALAPPDATA%\agy\bin\agy.exe` | 非 TTY 管道下可正常退出，支持 `PELICAN_AGY_BIN` 覆盖 |
| 零消耗登录核验 | `agy login --status` | 已登录返回退出码 `0` 与 `Signed in as <email> (Google OAuth).`；未登录返回 `1` |
| 模型目录读取 | `agy models` | `stderr` 输出进度提示，`stdout` 输出 `model_id\tdisplay_name`（TSV，无 JSON 标志） |
| 强度编码规律 | 模型 ID 后缀内嵌强度 | 如 `gemini-4-neon-low/medium/high/xhigh`、`claude-sonnet-5-5-low/medium/high`；Orchestrator 系列无强度后缀 |
| 无头单轮生成 | `agy --print --output-format json ...` | 单行 JSON：`conversation_id`、`status`（`"SUCCESS"`）、`response`、`duration_seconds`、`usage` |
| 流式标准输入投递 | `--input-format stream-json --output-format stream-json` | 从 `stdin` 读取单行 NDJSON 消息，彻底规避 Windows 多行参数与特殊字符转义边界问题 |
| 账号配额查询 | `agy usage --json` | 返回 `Gemini Models` 与 `Claude and GPT models` 的 `weekly` / `5h` 剩余比例 `remaining_fraction` 与 `reset_time` |

---

## 2. 模块拓扑与职责划分（含后续规划）

```text
pelecanus-codex/
├── app/
│   ├── prompt_store.py      [新增 ~200 行] 提示词预设建表迁移、CRUD、全局切换与删除保护
│   ├── agy_runner.py        [新增 ~340 行] agy 路径探测、环境净化、账号/配额探测、模型聚合与沙盒调用
│   ├── codex_runner.py      [既有 364 行]  本机 Codex CLI 探测、app-server RPC 与 --ephemeral 执行
│   ├── codex_sync.py        [扩展 ~190 行] 多 CLI（codex / agy）独立同步锁、后台自动同步与快照持久化
│   ├── usage_ledger.py      [扩展 ~125 行] codex-usage.sqlite3 增加 provider 列，兼容双 CLI 用量记账
│   ├── run_queries.py       [扩展 ~110 行] 账号筛选、部分索引与画廊分组扩展至 protocol IN ('codex','agy')
│   ├── server.py            [薄层接线]     路由转发、call_model 分发、循环组行级 protocol 持久化
│   └── web/
│       ├── prompts.js       [新增 ~240 行] 控制栏提示词快速切换下拉框、设置面板预设库编辑器与草稿保护
│       ├── groups.js        [扩展 ~185 行] 循环组模型行新增接入源（Codex / Antigravity）联动模型与强度
│       ├── admin.js         [扩展 ~395 行] 双 CLI 账号状态栏、按提供方手动同步与配额摘要渲染
│       ├── app.js           [微调 ~720 行] 详情弹窗展示提示词名称标签与 Antigravity 协议文案
│       ├── records.js       [微调 ~325 行] 记录页协议标识与提示词筛选/检索联动
│       └── index.html       [微调 ~255 行] 控制栏提示词选择器、预设管理区 DOM 与协议筛选项
└── tests/
    ├── test_prompt_presets.py [新增] 预设迁移回填、激活切换、内置重置、删除约束与并发快照单测
    └── test_agy_runner.py     [新增] 离线伪造 CLI 桩测试：TSV 聚合、指纹隔离、配额解析、超时强杀
```

---

## 3. 子系统一：提示词预设管理与快速切换

### 3.1 SQLite 数据模型与事务迁移（`monitor.sqlite3`）

所有建表与字段扩展并入 [`../app/server.py`](../app/server.py) `Monitor.__init__` 现有的单一 `BEGIN IMMEDIATE` 迁移事务，确保中途异常时完整回滚：

```sql
-- 1. 提示词预设主表
CREATE TABLE IF NOT EXISTS prompt_presets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE CHECK(length(trim(name)) BETWEEN 1 AND 60),
    content TEXT NOT NULL CHECK(length(trim(content)) > 0 AND length(content) <= 4000),
    is_builtin INTEGER NOT NULL DEFAULT 0 CHECK(is_builtin IN (0, 1)),
    created REAL NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1 CHECK(revision > 0),
    updated REAL NOT NULL
);

-- 2. 生成记录新增预设溯源列（既有 runs.prompt 完整正文快照保持不变）
ALTER TABLE runs ADD COLUMN prompt_id INTEGER REFERENCES prompt_presets(id) ON DELETE SET NULL;
ALTER TABLE runs ADD COLUMN prompt_name TEXT NOT NULL DEFAULT '';

-- 3. 循环组预留可选绑定列（第一版默认 NULL 表示跟随全局当前提示词，预留未来按组绑定扩展空间）
ALTER TABLE node_groups ADD COLUMN prompt_id INTEGER REFERENCES prompt_presets(id) ON DELETE SET NULL;
```

**存量库无损迁移步骤**

每次启动先检查 `PRAGMA table_info`，仅补缺列。将 `active_prompt_id` 纳入 `DEFAULTS` 和持久化白名单。仅首次建库或预设表为空时执行以下导入。重复启动优先恢复已选 ID，失效时先匹配原正文，无法匹配则保留为新预设。内置项唯一，名称固定。
1. 若 `prompt_presets` 为空，插入内置预设 `默认鹈鹕骑行`（`content = PROMPT`，`is_builtin = 1`）。
2. 读取 `settings` JSON 中的既有 `task_prompt`：
   - 若等于默认 `PROMPT`，将 `settings.active_prompt_id` 设为内置预设 `id`；
   - 若用户已自定义过提示词，自动新建预设 `原自定义提示词`（`content = saved['task_prompt']`，`is_builtin = 0`），并将 `settings.active_prompt_id` 指向该预设。
3. 存量历史 `runs` 记录保持原 `prompt` 快照不变，`prompt_name` 为空字符串时界面回退显示为 `历史提示词`。

### 3.2 切换语义、并发安全与保护约束

1. **运行期无损切换**：
   - 全局切换 `active_prompt_id` **无需暂停循环组**。已提交运行的任务在 `INSERT INTO runs` 瞬间已将 `prompt`、`prompt_id`、`prompt_name` 固化到行记录与线程局部变量；新提示词仅作用于下一次定时触发或手动“生成一次”。
   - `Monitor.start_run` 重新上锁后校验节点、循环组和取消状态，直接采用此时的最新预设快照。仅切换或编辑提示词不会触发配置变更异常，也不会消耗队列次数。手动重试作为新请求读取当前预设。
2. **向后兼容双写**：
   - 切换 `active_prompt_id` 或保存当前激活预设正文时，在同一 SQLite 事务内同步写回 `settings.task_prompt`，使 `/api/state`、访客生成（`prepare_guest`）及内部设置读取保持兼容。
   - 请求参数和预设分开提交。旧 HTTP 接口仅在从未创建其他预设、内置预设也未编辑时允许无版本变更正文。其余无版本正文变更返回 409 提示刷新。内部 `Monitor.save` 在锁内同步更新正文。按 ID 编辑、删除、重置均须提交 `revision`，过期写入返回 409，保留草稿供复制或重载。
3. **内置与激活态保护**：
   - `is_builtin = 1` 的内置预设允许修改正文，但**禁止删除**，并提供 `reset` 接口一键恢复出厂 `PROMPT`。
   - 当前处于 `active_prompt_id` 激活状态的预设**禁止直接删除**，须先切换到其他预设后再删除；历史 `runs.prompt_id` 通过 `ON DELETE SET NULL` 自动解绑，同时保留当时固化的 `runs.prompt_name` 与 `runs.prompt`。

### 3.3 HTTP API 契约

| 方法与路径 | 鉴权 | 请求体 | 响应与语义 |
| --- | --- | --- | --- |
| `GET /api/state` | 公开 | — | 增量附带 `active_prompt_id`、`active_prompt_name`、`task_prompt`。仅管理用户额外收到 `prompts: [{id, name, is_builtin, revision}]` |
| `GET /api/admin/prompts` | 管理权限 | — | 返回完整预设数组 `[{id, name, content, is_builtin, active, revision, created, updated}]` |
| `POST /api/admin/prompts` | 管理权限 | `{name, content, activate?: bool}` | 校验名称（1–60 字唯一）与正文（1–4000 字无 `\x00`），创建预设并按需设为当前 |
| `POST /api/admin/prompts/{id}` | 管理权限 | `{name, content, revision}` | 更新指定预设并递增版本，激活项同步正文，历史快照不变 |
| `POST /api/admin/prompts/{id}/select` | 管理权限 | `{}` | 切换全局当前提示词，更新 `active_prompt_id` 与 `task_prompt`，触发多标签页实时刷新 |
| `POST /api/admin/prompts/{id}/reset` | 管理权限 | `{revision}` | 仅限 `is_builtin = 1` 预设，将名称与正文恢复为默认鹈鹕骑行提示词 |
| `POST /api/admin/prompts/{id}/delete` | 管理权限 | `{revision}` | 删除非内置且非当前激活的预设，返回 `{deleted: 1}` |

画廊按请求时的名称分组，管理记录支持 `prompt` 按快照名称精确筛选，`search` 包含预设名。`历史提示词` 保留给无名称的旧记录。改名或删除后仍能查询历史名称。同名快照归为一组。

创建、更新、切换和重置返回变更后的完整预设。名称禁止控制字符，首尾空白去除后判重。正文原样保存。预设写入的 JSON 上限为 48 KiB，允许 4000 个字符全部编码为转义代理对。

### 3.4 单页工作区前端交互（`app/web/prompts.js`）

- **首页控制栏一键切换**：在 `#gallery-testing-controls`（或概览区运行组下拉框旁）放置 `#gallery-current-prompt` 选择器，管理员/本机个人模式下无需展开设置即可一键切换，切换后通过 `operationMessage` 提示 `已切换提示词为「xxx」（下次生成生效）`。
- **设置面板预设工作台**：在“设置 → 提示词与参数”页签顶部增加预设列表条与操作按钮（`＋ 新建`、`复制副本`、`设为当前`、`恢复默认` / `删除`），保留 `1–4000` 字数实时计数与 独立的未保存草稿拦截（收起设置面板保留草稿，切换编辑项前如有未保存更改则确认提示）。
- **画廊与详情溯源**：作品详情弹窗（`#detail-dialog`）元信息栏展示 `提示词：{prompt_name || '历史提示词'}`；画廊分组选择器（`#group-filter`）新增 `按提示词分组`（`group_by = 'prompt'`）。

---

## 4. 子系统二：本机 Antigravity CLI（`agy`）接入架构（暂缓）

以下命令仅供后续验证。接入前将协议判断集中到本机 CLI 的统一入口，覆盖地址与凭据校验、`node_ready`、`_selected_nodes`、快照、调度、单次和重试、统计、账号筛选及前端按钮。旧客户端不得静默重写含其他协议的组。

### 4.1 四协议矩阵与循环组行级混排

将系统协议枚举从 `("responses", "chat", "codex")` 扩展为 `("responses", "chat", "codex", "agy")`：

| 协议 (`protocol`) | `base_url` | 凭据管理 | `mask_url` 展示文案 | 访客模式 |
| --- | --- | --- | --- | --- |
| `codex` | `codex://local` | Codex CLI 自管登录态 | `本机 Codex · ChatGPT 登录` | 禁止 |
| `agy` | `agy://local` | Antigravity CLI 自管 Google OAuth | `本机 Antigravity · Google 登录` | 禁止 |
| `responses` | `https://.../v1` | `nodes.api_key` | 域名首尾脱敏 | 允许 |
| `chat` | `https://.../v1` | `nodes.api_key` | 域名首尾脱敏 | 允许 |

**循环组成员行级协议扩展**：
- `Monitor._group_pairs` 与 `Monitor.save_group` 中的组合键由 `(model, effort)` 升级为 **`(protocol, model, effort)`**，每行数据结构为 `{protocol: "codex" | "agy", model, effort, repeat_count}`（缺省 `protocol` 自动回退为 `"codex"` 以兼容旧请求）。
- 循环组编辑器（[`../app/web/groups.js`](../app/web/groups.js)）每行增加紧凑型“接入源”下拉框（`本机 Codex` / `本机 Antigravity`），联动过滤对应 CLI 已同步的模型与思考强度目录，原生支持**同一循环组内混排 Codex 与 Antigravity 模型串行轮转对比**。

### 4.2 `app/agy_runner.py` 核心设计细则

#### 4.2.1 可执行文件探测与环境剥离
- **探测顺序**：`os.environ.get("PELICAN_AGY_BIN")` → Windows `%LOCALAPPDATA%\agy\bin\agy.exe` → `shutil.which("agy.exe")` / `shutil.which("agy")`。校验目标必须是真实文件且拒绝 `.bat` / `.cmd` / `.ps1` 批处理包装。
- **计费隔离环境（`agy_environment`）**：复制环境变量后剔除 `GEMINI_API_KEY`、`GOOGLE_API_KEY`、`ANTHROPIC_API_KEY`、`OPENAI_API_KEY`。四项清理无法保证个人订阅计费。按[官方认证说明](https://antigravity.google/docs/install/?tab=cli)核查 ADC、`AGY_ADC_AUTH`、`modelProvider` 与项目计费，探测和生成使用相同配置，无法核实授权计费来源时停止。

#### 4.2.2 零消耗身份探测、独立指纹命名空间与配额读取
- **身份探测**：在临时空目录运行 `agy login --status`（超时 10 秒，`stdin=subprocess.DEVNULL`），匹配 `Signed in as <email> (<auth_method>).`。
- **脱敏指纹隔离**：采用 `"acct-" + sha256(("agy-person-v1:" + email.casefold()).encode()).hexdigest()[:12]`：
  - 保持 `acct-[0-9a-f]{12}` 格式，无缝复用全站现有的正则校验与数据库索引；
  - 与 Codex 的 `"chatgpt-person-v2:"` 前缀物理隔离——即使同一邮箱同时登录 Codex 与 Antigravity，也会生成两个独立指纹，`account_label` 标为 `AGY · s***@domain.com · <hash>`，画廊与记录页可精确按 CLI 账号分流筛选与批量清理。
- **配额快照伴随同步**：账号已登录时顺带调用一次 `agy usage --json`（超时 8 秒，解析异常自动降级不阻断模型同步），提取各模型组（`Gemini Models`、`Claude and GPT models`）的 `weekly` 与 `5h` `remaining_fraction` 及 `reset_time`，存入同步快照供前端状态条展示（如 `Gemini 周额度 63% · Claude/GPT 周额度 0%`）。

#### 4.2.3 模型目录后缀归一化与双向解析
针对 `agy models` 将强度作为后缀拼入模型 ID 的设计，在 `available_models` 中执行无损聚合：

1. **解析与聚合**：扫描 `stdout` 中含 `\t` 的行，提取 `(raw_id, display_name)`。若 `raw_id` 以 `-none`、`-minimal`、`-low`、`-medium`、`-high`、`-xhigh`、`-max` 结尾（且同前缀存在多档或显示名含括号强度标注如 `(High)`），聚合为基础模型项：
   ```json
   {
     "provider": "agy",
     "model": "gemini-4-neon",
     "name": "Gemini 4 Neon",
     "efforts": ["low", "medium", "high", "xhigh"],
     "default_effort": "medium",
     "effort_models": {
       "low": "gemini-4-neon-low",
       "medium": "gemini-4-neon-medium",
       "high": "gemini-4-neon-high",
       "xhigh": "gemini-4-neon-xhigh"
     }
   }
   ```
2. **无后缀模型直通**：如 `gemini-pro-orchestrator-neon` 无强度后缀，归一化为 `efforts: ["medium"]`、`effort_models: {"medium": "gemini-pro-orchestrator-neon"}`。
3. **执行期模型解析（`resolve_agy_target(model, effort, catalog)`）**：优先查 `effort_models[effort]`；若缓存未命中且 `model` 不含已知强度后缀，则尝试 `{model}-{effort}`（Orchestrator 系列保持原名），并将结果同时传给 `--model <resolved_id>` 与 `--effort <effort>`（当 `effort` 在 `agy` 支持的 `none|low|medium|high|xhigh|max` 范围内时）。

#### 4.2.4 无头只读沙盒调用与进程生命周期控制
每次调用创建独立临时目录 `tempfile.TemporaryDirectory(prefix="pelican-agy-")`，工作目录 `cwd` 指向该空目录，避开仓库上下文。另须隔离[全局 Hooks 与 MCP](https://antigravity.google/docs/settings/?tab=cli)，核实[系统沙盒支持](https://antigravity.google/docs/sandbox/)及会话留存策略。未确认隔离有效时拒绝生成。

- **推荐投递通道（`stream-json` 标准输入管道）**：
  ```python
  command = agy_command() + [
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--disable-slash-commands",
      "--sandbox",
      "--print-timeout", f"{int(config['timeout_seconds'])}s",
      "--model", resolved_model_id,
      *effort_args,
      "--settings", json.dumps({
          "toolPermission": "strict",
          "notifications": False,
          "enableTerminalSandbox": True,
      }),
  ]
  ```
  启动子进程（附加 [`../app/local_runtime.py`](../app/local_runtime.py) 的 `process_options()` 以启用 Windows `CREATE_NO_WINDOW`），向 `stdin` 写入单条用户指令 JSON 行后**立即关闭 `stdin`**。按[官方流式协议](https://antigravity.google/docs/cli/headless/)写入 `{"event":"user","message":{"content":"..."}}`，并发限量读取标准输出与错误流，检查退出码、唯一终态 `event=result` 和 `result.status`。仅使用 `result.response` 与 `result.usage`，不累加中间事件。
- **严禁自动授权工具**：不传 `--dangerously-skip-permissions`，配合 `--sandbox` 与 `toolPermission: "strict"`，明确拒绝文件写入和工具执行，独立验证权限策略和终态正文。
- **取消与超时强杀**：以 `0.25s` 步长轮询 `process.poll()`、`cancel_event` 与墙钟 `deadline`；一旦取消或超时，调用 `stop_process(process, tree=True)` 强杀完整进程树。
- **错误语义映射**：
  - 配额/限流（`QUOTA_EXHAUSTED`、`weekly limit`、`5-hour limit`、`rate limit`）→ 提示具体模型组配额不足并计入普通请求失败（连续 2 次触发自动暂停）；
  - 登录失效（`not signed in`、`authentication`、`login required`）→ 统一由 `perform_test` 和调度器捕获公共 `CLIAccountError`（`code = 'not_logged_in'`），立即触发 `Monitor._pause_for_account` 暂停循环。

### 4.3 多 CLI 同步协调与独立用量账本扩展

#### 4.3.1 多提供方同步表 `cli_sync`
在 `monitor.sqlite3` 新增多提供方同步表（同时保留 `codex_sync` 单行镜像以兼容既有 `/api/admin/codex/*` 读取）：

```sql
CREATE TABLE IF NOT EXISTS cli_sync (
    provider TEXT PRIMARY KEY CHECK(provider IN ('codex', 'agy')),
    account TEXT NOT NULL,
    models TEXT NOT NULL
);
```

- **按需门控**：`Monitor._require_schedule_account` 检查当前选中循环组实际启用的 `protocol` 集合——仅含 `agy` 成员的循环组只需 `agy` 已同步即可运行，不强制要求本机安装或登录 Codex，反之亦然；混排组则校验双方均已就绪。
- **自动与手动同步路由**：
  - 本机个人版启动或重开首个页面时，后台线程自动同步本机已安装的 `codex` 与 `agy`（未安装的 CLI 静默标记 `installed: false`，不显示红色报错）；
  - 新增 `GET /api/admin/cli/status`、`POST /api/admin/cli/sync`（`{provider: "codex" | "agy" | "all"}`）与 `POST /api/admin/cli/models`（`{provider, account}`），同时完整保留 `/api/admin/codex/*` 旧路由契约。

#### 4.3.2 查询层与独立用量账本（`codex-usage.sqlite3`）
- [`../app/run_queries.py`](../app/run_queries.py)：
  - `account_filter("api")` 更新为 `r.protocol NOT IN ('codex', 'agy')`；
  - `account_filter("acct-...")`、`account_options` 及已知账号索引扩展为 `protocol IN ('codex', 'agy')`。
- [`../app/usage_ledger.py`](../app/usage_ledger.py)：
  - `attempts` 表增量迁移 `ALTER TABLE attempts ADD COLUMN provider TEXT NOT NULL DEFAULT 'codex'`；
  - 将 `agy` 返回的 `usage` 字段统一映射至账本标准键（`input_tokens`、`cache_read_tokens -> cached_input_tokens`、`output_tokens`、`thinking_tokens -> reasoning_output_tokens`、`total_tokens`），会话标识 `conversation_id` 记入 `thread_id` 列，且延续“绝不写入提示词正文、生成结果或凭据”的隐私铁律。

---

## 5. 分阶段落地与验证计划

### 阶段一：提示词预设管理与快速切换
1. 新增 `app/prompt_store.py` 与 `app/web/prompts.js`，完成 `prompt_presets` 迁移、API 接线、控制栏快速切换器、预设管理面板与画廊按提示词分组。
2. 仅放行本阶段文件并更新两套 Docker 构建。检查预设表重复迁移与回滚、切换不丢队列、跨标签保存冲突、删除后溯源、管理权限和草稿退出清除。
3. 通过 `tests/test_prompt_presets.py` 和 `tests/test_prompt_presets.cjs` 的隔离服务与双标签页测试验证完整交互。`test_live_sync.cjs` 仅验证通用同步机制。

### 阶段二及以后（暂缓）

先独立验证公共协议和账号异常抽取的 Codex 回归，再验证 AGY 进程与用量适配，最后开放混排。覆盖单侧安装、同步期间换号、关闭页面后迟到的结果、登录失效、重试、取消、缺失与重复终态。
1. 新增 `app/agy_runner.py`，扩展 [`../app/codex_sync.py`](../app/codex_sync.py)、[`../app/usage_ledger.py`](../app/usage_ledger.py)、[`../app/run_queries.py`](../app/run_queries.py) 与循环组行级协议支持。
2. 升级前端 [`../app/web/groups.js`](../app/web/groups.js)、[`../app/web/admin.js`](../app/web/admin.js)、[`../app/web/app.js`](../app/web/app.js)、[`../app/web/records.js`](../app/web/records.js) 与 [`../app/web/index.html`](../app/web/index.html)。
3. 新增 `tests/test_agy_runner.py`（使用临时 Python 伪造 `agy` 桩脚本覆盖 `login --status`、`models` TSV 聚合、`usage --json`、`stream-json` 生成、配额耗尽、登录失效暂停与超时强杀，全程零真实外部请求）。

### 门禁验收命令
开发时按影响范围运行定向测试。合并门禁由 CI 执行：

```powershell
python -B -m unittest discover -s tests -p "test_*.py" -v
node --test tests/test_live_sync.cjs
git diff --check
```
