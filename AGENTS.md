# AGENTS.md — `pelecanus-codex` 协作与治理路由

本仓库是自托管模型接口与本机 Codex CLI 观察站（Manxue AI / Pelican Watch），基于 Python 3.11+ 标准库 HTTP 服务与 SQLite 存储，支持复用本机 Codex CLI 登录态（`--ephemeral` 隔离会话）或 OpenAI 兼容 API 节点生成 SVG/HTML 动画作品，提供公开画廊、管理后台、生成记录页、Token 用量账本与微信 GIF 导出。

本文仅维护目录地图、按任务规范路由、全局红线、常用命令与 `oil-dev` 开发约定；业务与部署细则以唯一单源文档为准，不在本文重复抄写。

---

## 核心目录与任务路由

### 1. 目录与关键文件职责

| 路径 | 职责边界 |
| --- | --- |
| [`app/server.py`](app/server.py) | HTTP 路由、鉴权、SQLite 建表迁移、循环组调度、SSE 页面保活、SVG/HTML 提取净化与静态分发 |
| [`app/codex_runner.py`](app/codex_runner.py) | 本机 Codex CLI 路径探测、手动账号与模型同步、邮箱脱敏指纹、`--ephemeral` 只读沙盒调用 |
| [`app/usage_ledger.py`](app/usage_ledger.py) | 独立 `codex-usage.sqlite3` Token 用量账本读写（与业务库 `monitor.sqlite3` 解耦） |
| [`app/gif_export.py`](app/gif_export.py) | 基于可选依赖 Playwright + Pillow 的无网络沙盒录制与微信 GIF 导出（640px / 10fps / 单实例锁） |
| [`app/local_runtime.py`](app/local_runtime.py) | 本机单实例目录锁与运行时辅助工具 |
| [`app/entrypoint.py`](app/entrypoint.py) | 容器 root 入口：修复 `/data` 持久卷属主（UID/GID `10001`）后降权启动服务 |
| [`app/windows_entrypoint.py`](app/windows_entrypoint.py) / [`app/PelicanWatch.spec`](app/PelicanWatch.spec) | Windows PyInstaller 单文件 EXE 入口、冻结态 `DATA_DIR` 解析与打包配置 |
| [`app/web/`](app/web/) | 原生前端：画廊（[`index.html`](app/web/index.html)、[`app.js`](app/web/app.js)）、后台（[`admin.html`](app/web/admin.html)、[`admin.js`](app/web/admin.js)）、记录页（[`records.html`](app/web/records.html)、[`records.js`](app/web/records.js)）、实时同步（[`live.js`](app/web/live.js)）、预览（[`previews.js`](app/web/previews.js)） |
| [`tests/`](tests/) | Python `unittest` 快测（`test_*.py`）、Node 内存单测（[`test_live_sync.cjs`](tests/test_live_sync.cjs)）及浏览器重测（其余 `test_*.cjs`） |
| [`docs/`](docs/) | 专项架构设计方案（提示词预设管理与本机 Antigravity CLI 接入蓝图） |
| [`Dockerfile`](Dockerfile) / [`compose.yaml`](compose.yaml) / [`zeabur/template.yaml`](zeabur/template.yaml) | 容器构建（内部 `8765`）、本机 Compose（映射 `127.0.0.1:18766:8765`）与 Zeabur 部署模板 |
| [`start.bat`](start.bat) / [`start.ps1`](start.ps1) / [`build-exe.ps1`](build-exe.ps1) | Windows 本机启动脚本（默认 `127.0.0.1:18765`）与 EXE 构建脚本 |

### 2. 按任务规范路由表

修改对应领域前先读指定单源文件，无关任务不预加载其他模块细则：

| 任务类型 | 必读单源文件 |
| --- | --- |
| Codex CLI 账号同步、脱敏身份或隔离调用 | [`app/codex_runner.py`](app/codex_runner.py)、[`README.md`](README.md#本机-codex--chatgpt-登录版)、[`tests/test_account_identity.py`](tests/test_account_identity.py)、[`tests/test_account_stability.py`](tests/test_account_stability.py) |
| 循环组调度、连续失败暂停、页面生命周期 | [`app/server.py`](app/server.py)、[`README.md`](README.md#功能)、[`tests/test_group_schedule.py`](tests/test_group_schedule.py)、[`tests/test_failure_pause.py`](tests/test_failure_pause.py)、[`tests/test_page_lifecycle.py`](tests/test_page_lifecycle.py) |
| 本地时区格式化、画廊清理与收藏保护 | [`app/server.py`](app/server.py)、[`app/web/live.js`](app/web/live.js)、[`tests/test_local_time.py`](tests/test_local_time.py)、[`tests/test_public_cleanup.py`](tests/test_public_cleanup.py) |
| Token 用量账本与身份缺口标记 | [`app/usage_ledger.py`](app/usage_ledger.py)、[`tests/test_usage_ledger.py`](tests/test_usage_ledger.py) |
| SVG 下载净化、HTML 预览与微信 GIF 导出 | [`app/gif_export.py`](app/gif_export.py)、[`app/web/previews.js`](app/web/previews.js)、[`app/web/gif-export.js`](app/web/gif-export.js)、[`tests/test_gif_export.py`](tests/test_gif_export.py) |
| 端口、环境变量、容器部署与 EXE 打包 | [`README.md`](README.md#托管平台一键部署)、[`Dockerfile`](Dockerfile)、[`compose.yaml`](compose.yaml)、[`zeabur/template.yaml`](zeabur/template.yaml)、[`app/PelicanWatch.spec`](app/PelicanWatch.spec) |
| 新增受跟踪文件、调整白名单或拆分大文件 | [`.gitignore`](.gitignore)、[`Dockerfile`](Dockerfile)、[`app/PelicanWatch.spec`](app/PelicanWatch.spec)、[`tests/test_repo_governance.py`](tests/test_repo_governance.py) |
| 提示词预设切换或本机 Antigravity CLI 接入 | [`docs/prompts-and-agy-architecture.md`](docs/prompts-and-agy-architecture.md)、[`app/server.py`](app/server.py)、[`app/codex_runner.py`](app/codex_runner.py) |

---

## 全局协作与发布红线

1. **三远端边界与双端同步**：`origin`（GitHub `a2856479068/pelecanus`）为主开发与 PR 远端，`gitee`（Gitee `Stalin1216/pelecanus`）为自有镜像远端，`upstream`（`fishxcode/pelecanus`）为只读第三方上游（严禁推送或将 `main` 绑回 `upstream`）。变更须从最新 `main` 切分支走 `origin` PR 合并，对齐本地 `main` 后执行 `git push gitee main:main` 并核对双端 40 位 SHA 一致；严禁直推 `main`、严禁 `force push` 或镜像覆盖、严禁删分支。
2. **`.gitignore` 全拦截白名单同步**：[`.gitignore`](.gitignore) 顶部启用 `/*` 全拦截并逐条 `!` 放行。新增根目录文件、`app/` 模块或 `app/web/` 静态资源时，须同步核对 [`.gitignore`](.gitignore)、[`Dockerfile`](Dockerfile)、[`app/PelicanWatch.spec`](app/PelicanWatch.spec) 与 [`app/server.py`](app/server.py) 静态映射。
3. **运行态与凭据零入库**：严禁提交或清理本机 `app/data/`、`.runtime/`、`*.sqlite*`、`*.db`、`.env*`、API Key、口令哈希与 Codex 登录态；自动化测试须在独立临时目录无头静默运行。
4. **端口语义分离**：本机默认 `127.0.0.1:18765`（[`app/server.py`](app/server.py)、[`start.bat`](start.bat)、[`start.ps1`](start.ps1)）；容器内固定 `0.0.0.0:8765`（[`Dockerfile`](Dockerfile)、[`zeabur/template.yaml`](zeabur/template.yaml)）；本机 Compose 映射 `127.0.0.1:18766:8765`（[`compose.yaml`](compose.yaml)）。调整端口或 `ADMIN_TOKEN`（`6–256` 字符）等校验规则须代码与文档同步。
5. **测试控频与文件棘轮**：编码途中只跑局部单测，未改 `重构建` 清单不跑 EXE 打包，合并前跑一次完整门禁；常规代码文件 ≤ `500` 行，存量大文件由 [`tests/test_repo_governance.py`](tests/test_repo_governance.py) 棘轮锁定，只降不增。

---

## 常用入口命令

- **Windows 本机启动（默认 `http://127.0.0.1:18765/`）**：`.\start.bat` 或 `.\start.ps1`
- **跨平台直接启动**：`python app/server.py`（支持 `HOST`、`PORT`、`DATA_DIR`、`PELICAN_OPEN_BROWSER=0`）
- **单文件秒级快测**：`python -B -m unittest discover -s tests -p "test_repo_governance.py" -v`
- **全量快测（≤ 30 秒）**：`python -B -m unittest discover -s tests -p "test_*.py" -v` 与 `node --test tests/test_live_sync.cjs`
- **浏览器端到端重测（需 `playwright`）**：`Get-ChildItem tests/test_*.cjs -Exclude test_live_sync.cjs | ForEach-Object { node $_.FullName }`
- **Windows EXE 打包 / Compose 启动**：`.\build-exe.ps1` / `docker compose up -d --build`

---

## 开发约定（oil-dev）

- 快测：`python -B -m unittest discover -s tests -p "{target}"`
- 重测：`Get-ChildItem tests/test_*.cjs -Exclude test_live_sync.cjs | ForEach-Object { node $_.FullName }`
- 门禁：`python -B -m unittest discover -s tests -p "test_*.py" -v ; node --test tests/test_live_sync.cjs ; git diff --check`
- 高风险：`app/server.py`、`app/codex_runner.py`、`app/usage_ledger.py`、`app/entrypoint.py`、`Dockerfile`
- 重构建：`app/PelicanWatch.spec`、`app/windows_entrypoint.py`、`build-exe.ps1`
- 文件上限：`500`
