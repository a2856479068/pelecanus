"""Render a short, offline artwork recording in an isolated browser process."""
import html
import io
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time

from local_runtime import process_options, stop_process

EXPORT_SECONDS = 6
EXPORT_FPS = 10
EXPORT_EDGE = 640
EXPORT_TIMEOUT = 90
EXPORT_LIMIT = 15 * 1024 * 1024
_export_slot = threading.BoundedSemaphore(1)


class GIFExportError(ValueError):
    pass


class GIFExportBusy(GIFExportError):
    pass


def export_gif(document):
    """No database writes, model requests, shared profile, or persistent frames."""
    if not _export_slot.acquire(blocking=False):
        raise GIFExportBusy('已有 GIF 正在导出，请完成后再试')
    try:
        if getattr(sys, 'frozen', False):
            raise GIFExportError('此功能请使用 Python 启动程序，并安装 requirements-gif.txt 中的依赖')
        with tempfile.TemporaryDirectory(prefix='pelican-gif-') as folder:
            root = Path(folder)
            source, target = root / 'source.json', root / 'animation.gif'
            source.write_text(json.dumps({'document': document}), encoding='utf-8')
            with (root / 'worker.log').open('w+b') as log:
                env = {key: value for key, value in os.environ.items()
                       if key not in ('ADMIN_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN')}
                process = subprocess.Popen([sys.executable, str(Path(__file__).resolve()), str(source), str(target)],
                                           cwd=root, stdout=log, stderr=log, env=env, **process_options())
                try:
                    process.wait(timeout=EXPORT_TIMEOUT)
                except subprocess.TimeoutExpired:
                    raise GIFExportError('GIF 导出超时，已停止渲染；请稍后重试') from None
                finally:
                    stop_process(process)
            if process.returncode or not target.is_file():
                error = root / 'error.txt'
                raise GIFExportError(error.read_text(encoding='utf-8') if error.is_file()
                                     else 'GIF 导出失败，请检查作品是否能在画廊正常播放')
            if target.stat().st_size > EXPORT_LIMIT:
                raise GIFExportError('GIF 超过 15 MB，请改用 SVG 下载')
            return target.read_bytes()
    except (OSError, subprocess.SubprocessError):
        raise GIFExportError('无法启动或完成 GIF 导出，请检查本机 Python 环境和临时目录权限') from None
    finally:
        _export_slot.release()


def _launch_browser(playwright):
    options = dict(headless=True, timeout=15000)
    explicit = os.environ.get('PELICAN_GIF_BROWSER')
    candidates = [dict(executable_path=explicit)] if explicit else []
    candidates.append({})
    if os.name == 'nt':
        candidates.extend([dict(channel='msedge'), dict(channel='chrome')])
    for candidate in candidates:
        try:
            return playwright.chromium.launch(**options, **candidate)
        except Exception:
            continue
    raise GIFExportError('未找到 GIF 渲染浏览器；请安装 Edge/Chrome，或运行 python -m playwright install chromium')


def render_gif(document, target):
    try:
        from PIL import Image
        from playwright.sync_api import sync_playwright
    except ImportError:
        raise GIFExportError('GIF 导出依赖未安装，请运行 python -m pip install -r app/requirements-gif.txt') from None

    frames, timestamps = [], []
    with sync_playwright() as playwright:
        browser = _launch_browser(playwright)
        try:
            context = browser.new_context(viewport={'width':1200, 'height':900}, device_scale_factor=1,
                                          accept_downloads=False, service_workers='block', reduced_motion='no-preference')
            context.route('**/*', lambda route: route.abort())
            page = context.new_page()
            context.on('page', lambda popup: popup.close() if popup != page else None)
            page.set_default_timeout(10000)
            page.on('dialog', lambda dialog: dialog.dismiss())
            # Some full Chromium builds crash when the initial empty page
            # creates a sandboxed srcdoc before its first committed navigation.
            page.goto('data:text/html,<!doctype html>')
            # The model's HTML runs in an opaque iframe with no network access,
            # cookies, local profile, parent access, or navigation permission.
            page.set_content('<!doctype html><meta charset="utf-8">'
                             '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; '
                             'frame-src about:; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; '
                             'img-src data: blob:; base-uri \'none\'; form-action \'none\'">'
                             '<style>html,body{margin:0;width:100%;height:100%;background:white}'
                             'iframe{display:block;border:0;width:100%;height:100%}</style>'
                             '<iframe sandbox="allow-scripts" srcdoc="' + html.escape(document, quote=True) + '"></iframe>')
            artwork = page.frame_locator('iframe').locator('svg')
            artwork.first.wait_for(state='attached')
            candidates = artwork.evaluate_all("elements => elements.map((e, index) => {const r=e.getBoundingClientRect(); return {index,x:r.x,y:r.y,width:r.width,height:r.height};})")
            visible = [item for item in candidates if item['width'] > 1 and item['height'] > 1]
            if not visible:
                raise GIFExportError('作品中没有可录制的 SVG 画面')
            bounds = max(visible, key=lambda item: item['width'] * item['height'])
            if max(bounds['width'], bounds['height']) > 4096:
                raise GIFExportError('作品画布超过 4096 像素，暂不支持 GIF 导出')
            art = artwork.nth(bounds['index'])
            # Expand the capture viewport once to include tall/fixed-width art.
            page.set_viewport_size({'width':min(4096, max(1200, math.ceil(bounds['x'] + bounds['width']))),
                                    'height':min(4096, max(900, math.ceil(bounds['y'] + bounds['height'])))})
            art.scroll_into_view_if_needed()
            bounds = art.bounding_box()
            if (not bounds or min(bounds['width'], bounds['height']) <= 0
                    or max(bounds['width'], bounds['height']) > 4096
                    or bounds['x'] < 0 or bounds['y'] < 0):
                raise GIFExportError('无法完整定位 SVG 画面，请检查作品布局')
            clip = {key:bounds[key] for key in ('x','y','width','height')}
            # Sample real browser playback: CSS, SMIL and JS share the same clock.
            # Actual timestamps keep playback speed correct if screenshots lag.
            started = time.monotonic()
            for index in range(EXPORT_SECONDS * EXPORT_FPS):
                delay = started + index / EXPORT_FPS - time.monotonic()
                if delay > 0:
                    time.sleep(delay)
                at = time.monotonic() - started
                if at >= EXPORT_SECONDS and frames:
                    break
                png = page.screenshot(type='png', clip=clip, animations='allow', timeout=10000)
                with Image.open(io.BytesIO(png)) as original:
                    frame = original.convert('RGB')
                    frame.thumbnail((EXPORT_EDGE, EXPORT_EDGE), Image.Resampling.LANCZOS)
                frames.append(frame)
                timestamps.append(at)
        finally:
            browser.close()
    if not frames:
        raise GIFExportError('没有录制到可用画面')
    # One shared palette prevents colors from flickering from frame to frame.
    samples = frames[::max(1, len(frames) // 12)]
    sheet = Image.new('RGB', (160, 160 * len(samples)), 'white')
    for index, frame in enumerate(samples):
        sample = frame.copy()
        sample.thumbnail((160, 160))
        sheet.paste(sample, (0, index * 160))
    palette = sheet.quantize(colors=256)
    quantized = [frame.quantize(palette=palette, dither=Image.Dither.FLOYDSTEINBERG) for frame in frames]
    ends = timestamps[1:] + [max(EXPORT_SECONDS, timestamps[-1] + 1 / EXPORT_FPS)]
    durations = [max(20, round((end - start) * 100) * 10) for start, end in zip(timestamps, ends)]
    quantized[0].save(target, format='GIF', save_all=True, append_images=quantized[1:],
                      duration=durations, loop=0, disposal=2, optimize=False)


if __name__ == '__main__':
    source, target = map(Path, sys.argv[1:3])
    try:
        render_gif(json.loads(source.read_text(encoding='utf-8'))['document'], target)
    except Exception as exc:
        message = str(exc) if isinstance(exc, GIFExportError) else 'GIF 渲染失败，请检查画廊中的动画能否正常播放'
        (target.parent / 'error.txt').write_text(message, encoding='utf-8')
        raise SystemExit(1)
