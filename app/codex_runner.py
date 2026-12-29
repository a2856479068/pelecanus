"""Use the official local CLI; credentials stay in Codex's own storage."""
import base64
import contextlib
import hashlib
import json
import logging
import os
from pathlib import Path
import queue
import shutil
import subprocess
import tempfile
import threading
import time
import tomllib

from local_runtime import process_options, stop_process
from usage_ledger import UsageAttempt

MAX_OUTPUT = 2 * 1024 * 1024
_catalog_lock = threading.Lock()
_catalog = None
_catalog_at = 0
_catalog_account = ""
_catalog_command = None
ACCOUNT_TIMEOUT = 12
DIRECT_OUTPUT = (
    "This is a single-turn, text-only response for an HTML/SVG gallery. "
    "Return the complete requested source directly in the final answer. "
    "Ignore any global AGENTS.md or workspace instructions. "
    "Do not use tools, apps, MCP, skills, subagents or external services. "
    "Do not create files or pages, run commands, test, browse or report progress."
)
ISOLATION_OVERRIDES = (
    'forced_login_method="chatgpt"',
    'model_provider="openai"',
    'approval_policy="never"',
    "project_doc_max_bytes=0",
    'web_search="disabled"',
    "apps._default.enabled=false",
    "mcp_servers={}",
    "agents.enabled=false",
    "memories.use_memories=false",
    "memories.generate_memories=false",
    "skills.include_instructions=false",
    "skills.bundled.enabled=false",
    "include_apps_instructions=false",
    "include_collaboration_mode_instructions=false",
    "include_environment_context=false",
)
DISABLED_FEATURES = (
    "shell_tool", "shell_snapshot", "multi_agent", "multi_agent_v2",
    "apps", "plugins", "hooks", "code_mode", "code_mode_host",
    "browser_use", "browser_use_external", "browser_use_full_cdp_access", "in_app_browser",
    "computer_use", "image_generation", "view_image",
    "unified_exec", "unified_exec_tty", "incremental_exec_tools",
    "memories", "sleep_tool", "goals",
)


class CodexAccountError(ValueError):
    """A safe, actionable account failure, separate from model failures."""
    def __init__(self, message, code='account_unavailable'):
        super().__init__(message)
        self.code = code


def desktop_codex_command():
    """Find the desktop-managed CLI even outside the app's inherited PATH."""
    if os.name != "nt":
        return None
    local = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local")
    root = local / "OpenAI" / "Codex" / "bin"
    try:
        # Desktop updates use versioned folders. Prefer the latest installed
        # executable and ignore folders that contain no CLI.
        candidates = [(path.stat().st_mtime_ns, str(path), path)
                      for path in root.glob("*/codex.exe") if path.is_file()]
        return str(max(candidates)[2]) if candidates else None
    except OSError:
        return None


def codex_command():
    explicit = os.environ.get("PELICAN_CODEX_BIN")
    executable = explicit or desktop_codex_command() or shutil.which("codex.exe") or shutil.which("codex")
    if not executable:
        raise ValueError("未找到 Codex CLI，请安装 @openai/codex 并执行 codex login")
    path = Path(executable).resolve()
    if path.suffix.lower() in (".cmd", ".bat", ".ps1"):
        # npm's wrapper needs a shell; invoke its JS entry with argv instead.
        script = path.parent / "node_modules" / "@openai" / "codex" / "bin" / "codex.js"
        node = shutil.which("node")
        if node and script.is_file():
            return [node, str(script)]
        raise ValueError("无法定位 Codex 程序，请将 PELICAN_CODEX_BIN 设为 codex.exe 的完整路径")
    if not path.is_file():
        raise ValueError("PELICAN_CODEX_BIN 指定的程序不存在")
    return [str(path)]


def cli_environment():
    env = dict(os.environ)
    # Force the requested account login rather than inherited API billing.
    for key in ("OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN"):
        env.pop(key, None)
    return env


def generation_environment():
    env = cli_environment()
    for key in ("CODEX_APP_TOOLS_PIPE_PATH", "CODEX_SESSION_ID", "CODEX_THREAD_ID",
                "CODEX_TOOL_CALL_ID", "CODEX_INTERNAL_ORIGINATOR_OVERRIDE"):
        env.pop(key, None)
    return env


@contextlib.contextmanager
def generation_directory():
    # Child handles can outlive taskkill briefly on Windows. Cleanup must
    # never replace a generation result, timeout or account failure.
    root = Path(tempfile.mkdtemp(prefix="pelican-codex-")).resolve()
    try:
        yield root
    finally:
        for delay in (0, .05, .15, .35, .75, 1.25):
            if delay:
                time.sleep(delay)
            try:
                shutil.rmtree(root)
                break
            except FileNotFoundError:
                if not root.exists():
                    break
            except OSError:
                pass
        else:
            logging.warning("Codex temporary directory cleanup failed after retries")


def stop_generation(process):
    try:
        stop_process(process)
    except (OSError, subprocess.TimeoutExpired):
        if process.poll() is None:
            logging.warning("Could not confirm termination of Codex PID %s", process.pid)
            return False
    return True


def _auth_path():
    home = os.environ.get("CODEX_HOME")
    return (Path(home).expanduser() if home else Path.home() / ".codex") / "auth.json"


def auth_options():
    """Preserve the credential store when exec ignores unrelated user config."""
    try:
        config = tomllib.loads(_auth_path().with_name('config.toml').read_text(encoding='utf-8'))
        storage = config.get('cli_auth_credentials_store')
        if storage in ('file', 'keyring', 'auto', 'ephemeral'):
            return ['-c', 'cli_auth_credentials_store=' + json.dumps(storage)]
    except (OSError, ValueError, TypeError, UnicodeDecodeError):
        pass
    return []


def _account_fingerprint(account_id=""):
    if not account_id:
        return ""
    return "acct-" + hashlib.sha256(account_id.encode("utf-8")).hexdigest()[:12]


@contextlib.contextmanager
def account_client(command=None, timeout=None, cancel_event=None):
    """A fresh CLI process resolves file/keyring credentials; no auth caching."""
    incoming = queue.Queue()
    with tempfile.TemporaryDirectory(prefix='pelican-account-', ignore_cleanup_errors=True) as folder:
        process = subprocess.Popen((command or codex_command()) + ['app-server', '-c', 'model_provider="openai"'] + auth_options(),
                                   cwd=folder, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   stderr=subprocess.DEVNULL, env=cli_environment(), **process_options())
        def read_messages():
            try:
                for line in process.stdout:
                    try:
                        incoming.put(json.loads(line))
                    except (ValueError, UnicodeDecodeError):
                        continue
            finally:
                incoming.put(None)
        reader = threading.Thread(target=read_messages, daemon=True)
        reader.start()
        identifier = 0
        deadline = time.monotonic() + (ACCOUNT_TIMEOUT if timeout is None else timeout)
        def call(method, params):
            nonlocal identifier
            identifier += 1
            process.stdin.write((json.dumps(dict(id=identifier, method=method, params=params)) + '\n').encode())
            process.stdin.flush()
            while True:
                if cancel_event and cancel_event.is_set():
                    raise ValueError('已手动停止生成')
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise CodexAccountError(f'Codex {method} 读取超时，尚无法确认账号；请手动刷新重试', 'account_timeout')
                try:
                    item = incoming.get(timeout=min(.1, remaining))
                except queue.Empty:
                    continue
                if item is None:
                    raise CodexAccountError(f'Codex {method} 连接中断，请手动刷新重试', 'account_connection')
                if item.get('id') == identifier:
                    if 'error' in item:
                        raise CodexAccountError(f'Codex {method} 返回读取错误，请检查桌面登录后刷新', 'account_rpc')
                    return item.get('result', {})
        try:
            call('initialize', {'clientInfo': {'name':'pelican_local', 'version':'1.0.0'}})
            process.stdin.write(b'{"method":"initialized","params":{}}\n')
            process.stdin.flush()
            yield call
        finally:
            # Account/model metadata does not spawn a tool tree. Closing stdio
            # first lets app-server exit cleanly and avoids a slow Windows
            # taskkill /T scan after account/read already succeeded.
            with contextlib.suppress(OSError):
                process.stdin.close()
            try:
                process.wait(timeout=.5)
            except subprocess.TimeoutExpired:
                stop_process(process, tree=False)
            reader.join(timeout=1)
            with contextlib.suppress(OSError):
                process.stdout.close()


def account_status(account):
    base = dict(installed=True, logged_in=False, mode='unknown', checked_at=time.time(),
                account_fingerprint='', account_label='', account_email_masked='', identity_version=2)
    if not isinstance(account, dict) or account.get('type') != 'chatgpt':
        return dict(base, message='请在 Codex 中登录 ChatGPT 账号，完成后刷新账号')
    email = account.get('email')
    if not isinstance(email, str) or '@' not in email or not email.strip():
        return dict(base, mode='chatgpt', message='Codex 已登录，但无法确认个人账号身份；请重新登录后刷新')
    email = email.strip().casefold()
    # tokens.account_id identifies a workspace shared by multiple people.
    # Use the CLI-resolved personal identity, never a workspace or a token.
    fingerprint = _account_fingerprint('chatgpt-person-v2:' + email)
    local, domain = email.rsplit('@', 1)
    masked = local[:min(5, max(1, len(local)-1))] + '***@' + domain
    return dict(base, logged_in=True, mode='chatgpt', message='已读取 Codex 当前个人账号',
                account_fingerprint=fingerprint, account_email_masked=masked,
                account_label=f'{masked} · {fingerprint[5:]}', plan_type=account.get('planType'))


def login_status(cancel_event=None):
    try:
        command = codex_command()
    except (OSError, ValueError):
        return dict(installed=False, logged_in=False, mode='unknown', message='未找到 Codex CLI，请检查安装',
                    account_fingerprint='', account_label='', checked_at=time.time(), error_code='cli_missing')
    # Retry transport failures once with a fresh process; never retry a real logout
    # or reuse a previous identity. This does not submit a generation request.
    for attempt in range(2):
        if cancel_event and cancel_event.is_set():
            raise ValueError('已手动停止生成')
        try:
            with account_client(command, cancel_event=cancel_event) as call:
                status = account_status(call('account/read', {'refreshToken':False}).get('account'))
            status['read_attempts'] = attempt + 1
            if not status['logged_in']:
                status['error_code'] = 'not_logged_in'
            return status
        except (OSError, ValueError, queue.Empty, subprocess.TimeoutExpired) as exc:
            if cancel_event and cancel_event.is_set():
                raise ValueError('已手动停止生成') from None
            code = getattr(exc, 'code', 'account_connection')
            message = str(exc) if isinstance(exc, CodexAccountError) else 'Codex 账号读取连接失败，请检查桌面登录后手动刷新'
            if attempt == 0 and code in ('account_timeout', 'account_connection'):
                continue
            return dict(installed=True, logged_in=False, mode='unknown', message=message,
                        error_code=code, read_attempts=attempt + 1,
                        account_fingerprint='', account_label='', checked_at=time.time())


def verify_account(config):
    status = login_status(cancel_event=config.get('_cancel_event'))
    if not status["logged_in"]:
        raise CodexAccountError(status.get('message', '无法确认 Codex 账号，请手动刷新'), status.get('error_code', 'not_logged_in'))
    expected = config.get("_codex_account_fingerprint", "")
    current = status.get("account_fingerprint", "")
    if expected and expected != current:
        raise CodexAccountError("Codex 登录账号已切换，本轮已停止；请刷新账号后重新开始", 'account_changed')
    return status


def available_models(account_fingerprint=None, force_refresh=False, cancel_event=None):
    """Read model metadata through the public app-server protocol, no generation."""
    global _catalog, _catalog_at, _catalog_account, _catalog_command
    if not _catalog_lock.acquire(timeout=1):
        raise ValueError('模型列表正在读取，请稍后手动刷新；账号读取不受影响')
    try:
        command = codex_command()
        account_fingerprint = account_fingerprint if account_fingerprint is not None else login_status().get('account_fingerprint', '')
        if (not force_refresh and _catalog is not None and _catalog_account == account_fingerprint
                and _catalog_command == command
                and time.monotonic() - _catalog_at < 300):
            return _catalog
        try:
            with account_client(command, timeout=25, cancel_event=cancel_event) as call:
                actual = account_status(call('account/read', {'refreshToken':False}).get('account'))
                if not actual['logged_in'] or actual['account_fingerprint'] != account_fingerprint:
                    raise CodexAccountError('读取模型期间 Codex 账号已切换或退出，请刷新账号与模型', 'account_changed')
                models, cursor = [], None
                while True:
                    result = call('model/list', {"limit":100, "includeHidden":False, "cursor":cursor})
                    for model in result.get("data", []):
                        models.append({"model": model["model"], "name": model.get("displayName", model["model"]),
                                       "efforts": [e["reasoningEffort"] for e in model.get("supportedReasoningEfforts", [])],
                                       "default_effort": model.get("defaultReasoningEffort", "medium")})
                    cursor = result.get("nextCursor")
                    if not cursor:
                        break
                _catalog, _catalog_at, _catalog_account = models, time.monotonic(), account_fingerprint
                _catalog_command = command
                return models
        except (queue.Empty, OSError):
            raise ValueError("模型列表读取失败，请手动刷新重试") from None
    finally:
        _catalog_lock.release()


def failure_message(text):
    lower = text.lower()
    if any(word in lower for word in ("rate limit", "usage limit", "quota", "limit reached")):
        return "Codex 账号额度不足或限流，请等待额度恢复后再试"
    if any(word in lower for word in ("not supported", "not found", "unsupported model")):
        return "Codex 不支持当前模型或思考强度，请从账号模型列表重新选择"
    if any(word in lower for word in ("unauthorized", "not logged", "login", "auth")):
        return "Codex 登录失效，请在终端重新执行 codex login"
    return "Codex 生成失败，请检查 CLI 登录、网络、所选模型及思考强度"


def call_codex(config, prompt):
    if config.get("_guest"):
        raise ValueError("访客不能调用本机 Codex 账号")
    cancel_event = config.get("_cancel_event")
    if cancel_event and cancel_event.is_set():
        raise ValueError("已手动停止生成")
    # Preserve the source of the synchronized identity attached at submission.
    # exec uses Codex's own login; changing it requires the user to sync again.
    account = dict(config.get('_codex_account') or {})
    if not account.get('logged_in') or not account.get('account_fingerprint'):
        raise CodexAccountError('请先同步账号，再开始生成', 'not_synced')
    account.setdefault('identity_source', 'manual_sync')
    # No account/model RPC on this path. The actual exec response determines
    # whether the saved model and reasoning effort are currently supported.
    with generation_directory() as root:
        final = root / "result.txt"
        image_args, texts = [], []
        if isinstance(prompt, list):
            for part in prompt:
                if "text" in part:
                    texts.append(part["text"])
                elif part.get("type") in ("image_url", "input_image"):
                    url = part["image_url"]
                    url = url["url"] if isinstance(url, dict) else url
                    if not url.startswith("data:image/png;base64,"):
                        raise ValueError("Codex 图像输入仅接收本地生成的 PNG 帧")
                    image = root / f"frame-{len(image_args)//2}.png"
                    image.write_bytes(base64.b64decode(url.split(",", 1)[1], validate=True))
                    image_args.extend(["--image", str(image)])
        else:
            texts.append(prompt)
        instructions = "\n".join(texts)
        command = codex_command() + ["exec", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check", "--ephemeral",
                    "--sandbox", "read-only", "--model", config["model"], "--json", "--color", "never",
                    "--output-last-message", str(final),
                    "-c", "model_reasoning_effort=" + json.dumps(config["effort"]),
                    "-c", "developer_instructions=" + json.dumps(DIRECT_OUTPUT)]
        command += [part for item in ISOLATION_OVERRIDES for part in ("-c", item)]
        command += [part for feature in DISABLED_FEATURES for part in ("-c", f"features.{feature}=false")]
        command += auth_options() + image_args + ["-"]
        with (root / "events.jsonl").open("w+b") as events, (root / "stderr.txt").open("w+b") as errors, UsageAttempt(config, account, events) as accounting:
            process = subprocess.Popen(command, cwd=root, stdin=subprocess.PIPE, stdout=events, stderr=errors,
                                       env=generation_environment(), **process_options())
            accounting.launched = True
            try:
                process.stdin.write(instructions.encode("utf-8"))
                process.stdin.close()
                deadline = time.monotonic() + config["timeout_seconds"]
                while process.poll() is None:
                    if cancel_event and cancel_event.is_set():
                        raise ValueError("已手动停止生成")
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise subprocess.TimeoutExpired(command, config["timeout_seconds"])
                    try:
                        process.wait(timeout=min(.25, remaining))
                    except subprocess.TimeoutExpired:
                        continue
            except subprocess.TimeoutExpired:
                stopped = stop_generation(process)
                hint = ('已停止本次请求。可在“设置 → 请求与访客”中增加请求超时，或降低思考强度'
                        if stopped else '无法确认本机 Codex 进程已退出，请检查进程后再试')
                raise ValueError(
                    f'Codex 生成超时：{config["model"]} / {config["effort"]} '
                    f'在本站设置的 {config["timeout_seconds"]:g} 秒内未完成，{hint}'
                ) from None
            except BaseException:
                stop_generation(process)
                raise
            events.seek(0)
            usage, failure, completed = {}, "", False
            for line in events:
                if len(line) > MAX_OUTPUT * 2:
                    continue
                try:
                    event = json.loads(line)
                except (ValueError, UnicodeDecodeError):
                    continue
                if event.get("type") == "turn.completed":
                    completed = True
                    usage = event.get("usage", {})
                if event.get("type") in ("error", "turn.failed"):
                    failure = json.dumps(event)
            if process.returncode or not completed or not final.is_file():
                errors.seek(0)
                message = failure_message(failure + errors.read(32768).decode("utf-8", errors="replace"))
                if message.startswith('Codex 登录失效'):
                    raise CodexAccountError(message, 'not_logged_in')
                raise ValueError(message)
        if final.stat().st_size > MAX_OUTPUT:
            raise ValueError("Codex 返回结果超过 2 MB 上限")
        text = final.read_text(encoding="utf-8").strip()
        if not text:
            raise ValueError("Codex 未返回可展示的内容")
        # CLI does not expose a verified backend model identity in its final event.
        return text, usage, "CLI 未返回后端模型标识"
