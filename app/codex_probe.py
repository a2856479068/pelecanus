"""Fixed low-effort Codex probes derived from ninehills/codex-probe. See probe_assets/NOTICES.txt."""
from __future__ import annotations

import base64
import gzip
import hashlib
import http.client
import io
import json
import math
import os
import re
import ssl
import stat
import struct
import threading
import time
import wave
from contextlib import closing
from pathlib import Path
from typing import Any

CA_BUNDLE = Path(__file__).resolve().parent / "probe_assets" / "roots.pem.gz"
CA_SHA256 = "2ef52ad56b4803e264045c915e55c236cbfa045b84b81efefc218a19eb44bd2b"
DEFAULT_MODEL = "gpt-6.3-astra"
DEFAULT_EFFORT = "low"
DEFAULT_AUTH_PATH = Path.home() / ".codex" / "auth.json"
USER_AGENT = "codex_cli_rs/0.180.0 (Mac OS; arm64)"


class SafetyStop(Exception):
    """必须终止本次运行，不再发送后续探针。"""


class RedirectBlocked(SafetyStop):
    pass


class InvalidCredentials(SafetyStop):
    pass


def tls_context() -> ssl.SSLContext:
    pem = gzip.decompress(CA_BUNDLE.read_bytes())
    if hashlib.sha256(pem).hexdigest() != CA_SHA256:
        raise SafetyStop
    # 不从环境加载代理、额外根证书或 SSLKEYLOGFILE。
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    ctx.load_verify_locations(cadata=pem.decode("ascii"))
    ctx.set_alpn_protocols(["http/1.1"])
    if not ctx.check_hostname or ctx.verify_mode != ssl.CERT_REQUIRED or ctx.keylog_filename:
        raise SafetyStop
    return ctx


def check_local_file(path: Path) -> None:
    absolute = path.absolute()
    if os.name == "nt":
        import ctypes

        if not re.fullmatch(r"[A-Za-z]:", absolute.drive) or ":" in str(absolute)[2:]:
            raise SafetyStop
        if ctypes.windll.kernel32.GetDriveTypeW(absolute.anchor) != 3:  # DRIVE_FIXED
            raise SafetyStop
    for item in (*reversed(absolute.parents), absolute):
        info = item.lstat()
        if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise SafetyStop
    if not stat.S_ISREG(info.st_mode):
        raise SafetyStop


def load_auth() -> tuple[str, str]:
    auth_path = DEFAULT_AUTH_PATH
    check_local_file(auth_path)
    with auth_path.open("r", encoding="utf-8") as f:
        data = json.load(f)
    tokens = data.get("tokens") or {}
    access_token = tokens.get("access_token")
    account_id = tokens.get("account_id")
    if not all(isinstance(value, str) and re.fullmatch(r"[!-~]+", value)
               for value in (access_token, account_id)):
        raise InvalidCredentials
    return access_token, account_id


def make_test_wav_base64(duration_sec: float = 0.5, sample_rate: int = 16000) -> tuple[str, str]:
    """用纯标准库在内存中生成一段 0.5s 双音提示音 (440Hz -> 880Hz) WAV."""
    n_samples = int(sample_rate * duration_sec)
    half = n_samples // 2
    samples: list[int] = []
    for i in range(n_samples):
        freq = 440.0 if i < half else 880.0
        # 简单淡入淡出避免爆音
        env = min(1.0, i / 400.0, (n_samples - 1 - i) / 400.0)
        val = int(14000 * env * math.sin(2.0 * math.pi * freq * i / sample_rate))
        samples.append(val)

    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(struct.pack(f"<{n_samples}h", *samples))

    raw = buf.getvalue()
    return base64.b64encode(raw).decode("ascii"), f"builtin wav {duration_sec:.1f}s ({len(raw)} B)"


def image_output(item):
    return item.get("type") in ("image_generation_call", "output_image") or any(
        part.get("type") == "output_image" for part in item.get("content") or [] if isinstance(part, dict)
    )


def send_probe(
    *,
    name: str,
    context: ssl.SSLContext,
    token: str,
    account_id: str,
    payload: dict[str, Any],
    timeout: float,
) -> dict[str, Any]:
    headers = {
        "Content-Type": "application/json",
        "Accept": "text/event-stream",
        "originator": "codex_cli_rs",
        "User-Agent": USER_AGENT,
        "chatgpt-account-id": account_id,
        "Authorization": f"Bearer {token}",
    }
    body = json.dumps(payload).encode("utf-8")

    result: dict[str, Any] = {
        "name": name,
        "ok": False,
        "http_status": None,
        "latency_ms": None,
        "headers": {},
        "model": None,
        "top_p_created": None,
        "top_p_completed": None,
        "temperature": None,
        "service_tier": None,
        "usage": None,
        "reply": "",
        "error": None,
        "events": [],
    }

    t0 = time.perf_counter()
    try:
        # HTTPSConnection 只发送这一条 POST，不解析 Location，不自动跟随跳转。
        with closing(http.client.HTTPSConnection("chatgpt.com", 443, timeout=timeout, context=context)) as conn:
            conn.set_debuglevel(0)
            conn.request("POST", "/backend-api/codex/responses", body=body, headers=headers)
            with conn.getresponse() as resp:
                result["http_status"] = resp.status
                if 300 <= resp.status < 400:
                    raise RedirectBlocked
                raw = resp.read(4194305)
                if len(raw) > 4194304:
                    raise SafetyStop
                raw_body = raw.decode("utf-8", errors="replace")
                if not 200 <= resp.status < 300:
                    result["latency_ms"] = round((time.perf_counter() - t0) * 1000)
                    result["error"] = f"HTTP {resp.status}"
                    return result
                resp_headers = {k.lower(): v for k, v in resp.headers.items()}
                keep_hdrs = [
                    "x-codex-plan-type",
                    "x-codex-active-limit",
                    "x-codex-primary-used-percent",
                    "x-codex-secondary-used-percent",
                    "x-codex-safety-buffering-enabled",
                    "x-codex-safety-buffering-faster-model",
                    "x-oai-request-id",
                    "cf-ray",
                ]
                result["headers"] = {k: resp_headers[k] for k in keep_hdrs if k in resp_headers}
    except (ssl.SSLError, SafetyStop):
        raise
    except Exception as e:
        result["latency_ms"] = round((time.perf_counter() - t0) * 1000)
        result["error"] = f"{type(e).__name__}: {e}"
        return result

    result["latency_ms"] = round((time.perf_counter() - t0) * 1000)

    text_chunks: list[str] = []
    for line in raw_body.splitlines():
        if not line.startswith("data: "):
            continue
        data_str = line[6:].strip()
        if not data_str or data_str == "[DONE]":
            continue
        try:
            ev = json.loads(data_str)
        except json.JSONDecodeError:
            result["error"] = "invalid event"
            continue

        et = ev.get("type", "")
        result["events"].append(et)

        if et.startswith("response.image_generation_call.") or image_output(ev.get("item") or {}):
            result["error"] = "unexpected image"
        elif et == "response.output_text.delta":
            text_chunks.append(ev.get("delta", ""))
        elif et == "response.created":
            r = ev.get("response") or {}
            result["model"] = r.get("model")
            result["top_p_created"] = r.get("top_p")
            result["temperature"] = r.get("temperature")
            result["service_tier"] = r.get("service_tier")
        elif et == "response.completed":
            r = ev.get("response") or {}
            if r.get("status", "completed") != "completed" or r.get("error") or any(
                image_output(item) for item in r.get("output") or []
            ):
                result["error"] = "invalid completion"
            result["model"] = r.get("model") or result["model"]
            result["top_p_completed"] = r.get("top_p")
            result["temperature"] = r.get("temperature", result["temperature"])
            result["service_tier"] = r.get("service_tier") or result["service_tier"]
            result["usage"] = r.get("usage")
        elif et in ("error", "response.failed", "response.incomplete", "response.cancelled", "response.refusal.delta"):
            result["error"] = et

    result["reply"] = "".join(text_chunks).strip()
    result["ok"] = (result["http_status"] == 200 and result["error"] is None
                    and "response.completed" in result["events"] and bool(result["reply"]))
    if result["ok"]:
        require_clean(result, token, account_id)
    return result


def valid_top_p(value):
    return type(value) in (int, float) and 0 <= value <= 1


def evaluate(text_res: dict[str, Any], audio_res: dict[str, Any]) -> dict[str, Any]:
    def pick_top_p(r: dict[str, Any]) -> float | None:
        return r["top_p_completed"] if r["top_p_completed"] is not None else r["top_p_created"]

    tp1 = pick_top_p(text_res)
    tp2 = pick_top_p(audio_res)

    if not (text_res["ok"] and audio_res["ok"] and valid_top_p(tp1) and valid_top_p(tp2)):
        overall = "error"
        summary = "检测异常（文本或音频检测未完整成功，不计入正常率）"
    elif all(abs(v - 1.0) < 1e-9 for v in (tp1, tp2)):
        overall = "ok"
        summary = "正常（top_p=1.0 且音频输入受支持）"
    else:
        overall = "degraded"
        summary = f"疑似降智：top_p 偏离 1.0 ({tp1} / {tp2})"

    return {
        "overall": overall,
        "summary": summary,
        "text_top_p": tp1,
        "audio_top_p": tp2,
    }


def require_clean(value: Any, token: str, account_id: str) -> None:
    # 拒绝从成功响应、元数据和文件名中回显凭证，先检查再截断或渲染。
    if isinstance(value, dict):
        for key, item in value.items():
            require_clean(key, token, account_id)
            require_clean(item, token, account_id)
    elif isinstance(value, (list, tuple)):
        for item in value:
            require_clean(item, token, account_id)
    elif isinstance(value, str):
        compact = "".join(value.split())
        if (token in compact or account_id in compact or
                re.search(r"(?i)\bbearer\s+|\bauthorization\s*[:=]|\beyJ[\w-]+\.[\w-]+\.", value) or
                re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]", value)):
            raise SafetyStop


def run(active) -> dict[str, Any]:
    """Run once without retries. Only fixed messages and validated numbers leave this module."""
    if not active():
        raise SafetyStop
    context = tls_context()
    token, account_id = load_auth()
    audio_b64, _ = make_test_wav_base64()
    mime = "audio/wav"
    text_payload = {
        "model": DEFAULT_MODEL,
        "instructions": "Reply with OK.",
        "input": [
            {
                "type": "message",
                "role": "user",
                "content": [{"type": "input_text", "text": "hi"}],
            }
        ],
        "reasoning": {"effort": DEFAULT_EFFORT},
        "store": False,
        "stream": True,
    }

    audio_payload = {
        "model": DEFAULT_MODEL,
        "instructions": "Briefly describe what you hear in the audio in under 12 words.",
        "input": [
            {
                "type": "message",
                "role": "user",
                "content": [
                    {"type": "input_text", "text": "What is in this audio?"},
                    {"type": "input_audio", "audio_url": f"data:{mime};base64,{audio_b64}"},
                ],
            }
        ],
        "reasoning": {"effort": DEFAULT_EFFORT},
        "store": False,
        "stream": True,
    }

    if not active():
        raise SafetyStop
    text_res = send_probe(
        name="text",
        context=context,
        token=token,
        account_id=account_id,
        payload=text_payload,
        timeout=30.0,
    )
    if not active():
        raise SafetyStop
    audio_res = send_probe(
        name="audio",
        context=context,
        token=token,
        account_id=account_id,
        payload=audio_payload,
        timeout=30.0,
    )

    verdict = evaluate(text_res, audio_res)
    for name in ("text_top_p", "audio_top_p"):
        value = verdict[name]
        if value is not None and not valid_top_p(value):
            raise SafetyStop
    require_clean(verdict, token, account_id)
    return {key: verdict[key] for key in ("overall", "text_top_p", "audio_top_p", "summary")}


def failure(summary):
    return dict(overall="error", text_top_p=None, audio_top_p=None, summary=summary)


def normalize_verdict(result):
    # Older probes could label a rejected audio request as degraded or
    # accept a single value as a complete pair. Preserve the raw saved data.
    if not isinstance(result, dict) or result.get("overall") not in ("ok", "degraded", "error"):
        return failure("检测异常（无效的检测结果）")
    if result["overall"] == "error":
        return result
    keys = ("text_top_p", "audio_top_p")
    if all(valid_top_p(result.get(k)) for k in keys) and "音频输入被拒绝或失效" not in str(result.get("summary")):
        return result
    corrected = failure("检测异常（文本或音频检测未完整成功，不计入正常率）")
    corrected.update({k: result[k] for k in keys if valid_top_p(result.get(k))})
    return corrected


def decode(value):
    if value == "pending":
        return {"overall": "pending"}
    try:
        return normalize_verdict(json.loads(value))
    except (ValueError, TypeError):
        return failure("检测异常（无效的检测结果）")


class ArtworkProbes:
    """One serial worker. Only newly completed artwork enters the persistent pending set."""

    def __init__(self, monitor, call):
        self.monitor = monitor
        self.call = call
        self.worker = None

    @staticmethod
    def install(db, columns):
        if "codex_probe" not in columns:
            db.execute("ALTER TABLE runs ADD COLUMN codex_probe TEXT")
        db.execute("CREATE INDEX IF NOT EXISTS pending_probes ON runs(id) WHERE codex_probe='pending'")
        # Never repeat a possibly billed request after an interrupted process.
        db.execute("UPDATE runs SET codex_probe=? WHERE codex_probe='pending'",
                   (json.dumps(failure("检测中断")),))

    @staticmethod
    def cancel(db):
        db.execute("UPDATE runs SET codex_probe=NULL WHERE codex_probe='pending'")

    def enqueue(self, db, run_id):
        # Caller holds monitor.lock through the artwork commit, so the worker
        # cannot see an unfinished transaction or race the idle transition.
        db.execute("UPDATE runs SET codex_probe='pending' WHERE id=?", (run_id,))
        if self.worker is None:
            self.worker = threading.Thread(target=self._drain, name="artwork-probes", daemon=True)
            try:
                self.worker.start()
            except RuntimeError:
                self.worker = None
                db.execute("UPDATE runs SET codex_probe=? WHERE id=?", (json.dumps(failure("检测未启动")), run_id))

    def _active(self, key):
        with self.monitor.lock, self.monitor.db() as db:
            return not self.monitor.stopped.is_set() and db.execute(
                "SELECT 1 FROM runs WHERE id=? AND started=? AND codex_probe='pending'", key
            ).fetchone() is not None

    def _measure(self, key):
        try:
            return normalize_verdict(self.call(lambda: self._active(key)))
        except (InvalidCredentials, FileNotFoundError):
            return failure("请检查本机 Codex 登录和证书文件")
        except (SafetyStop, ssl.SSLError):
            return failure("安全检查未通过，已停止检测")
        except Exception:
            return failure("检测失败")

    def _drain(self):
        monitor = self.monitor
        try:
            while True:
                with monitor.lock, monitor.db() as db:
                    row = db.execute("SELECT id,started FROM runs WHERE codex_probe='pending' ORDER BY id LIMIT 1").fetchone()
                    if not row or monitor.stopped.is_set():
                        self.worker = None
                        return
                key = tuple(row)
                result = self._measure(key)
                with monitor.lock, monitor.db() as db:
                    db.execute("UPDATE runs SET codex_probe=? WHERE id=? AND started=? AND codex_probe='pending'",
                               (json.dumps(result, allow_nan=False), *key))
        finally:
            with monitor.lock:
                if self.worker is threading.current_thread():
                    self.worker = None
