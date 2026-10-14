// GIF exports record existing artwork only; they never submit a generation.
(() => {
  let busy = false;
  document.addEventListener('click', async event => {
    const button = event.target.closest('button[data-gif-run]');
    if (!button || busy) return;
    busy = true;
    button.disabled = true;
    const dialog = document.createElement('dialog');
    dialog.innerHTML = '<h2>导出微信 GIF</h2><p role="status"></p><p class="field-note">录制约 6 秒，最长边 640 像素，循环播放。导出不会发起新的生成请求。</p><button class="button secondary" type="button">关闭</button>';
    dialog.querySelector('button').onclick = () => dialog.close();
    document.body.append(dialog);
    dialog.showModal();
    const message = dialog.querySelector('[role="status"]');
    const started = performance.now();
    const progress = setInterval(() => { message.textContent = `正在录制和编码…已用 ${Math.floor((performance.now() - started) / 1000)} 秒`; }, 1000);
    message.textContent = '正在准备导出…';
    try {
      const response = await fetch(`/api/admin/runs/${button.dataset.gifRun}/gif`, {
        method:'POST', credentials:'same-origin', cache:'no-store',
        headers:{'Content-Type':'application/json'}, body:'{}', signal:AbortSignal.timeout(100000)
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(response.status === 401 ? '请先登录管理后台，再导出 GIF。' : data.error || `导出失败（HTTP ${response.status}）`);
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = response.headers.get('Content-Disposition')?.match(/filename="([^"]+)"/)?.[1] || `pelican-${button.dataset.gifRun}.gif`;
      link.hidden = true;
      dialog.insertBefore(link, dialog.lastElementChild);
      link.click();
      dialog.close();
      dialog.remove();
      // Let the browser consume the download before releasing its Blob URL.
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (error) {
      message.textContent = error.name === 'TimeoutError' ? '导出超时，请稍后再试。' : error.message;
      message.classList.add('error');
      dialog.addEventListener('close', () => dialog.remove(), {once:true});
      if (!dialog.open) dialog.remove();
    } finally {
      clearInterval(progress);
      button.disabled = false;
      busy = false;
    }
  });
})();
