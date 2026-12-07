(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const live = $('live');
  const overlay = $('overlay');

  let lastStatus = null;
  let serverWasDown = false;
  let latestShown = null;
  let sessionsShown = null;

  const pad = (n) => String(n).padStart(2, '0');
  const time = (ts) => {
    if (!ts) return '—';
    const d = new Date(ts);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  };
  const ago = (ts) => {
    if (!ts) return '—';
    const s = Math.max(0, (Date.now() - ts) / 1000);
    if (s < 60) return `${s.toFixed(0)} 秒前`;
    if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
    return `${Math.floor(s / 3600)} 小时前`;
  };
  const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const modeLabel = (d) => ({
    idle: '等待指令',
    preview: '实时预览',
    capture: `延时摄影拍摄中（每 ${d.intervalSec} 秒一张）`,
    offline: '离线',
  }[d.mode] || d.mode);

  // 所有请求都用相对路径：内网 IP、外网域名、反向代理子路径都能直接用
  function reloadStream() {
    live.src = `stream?t=${Date.now()}`;
  }

  async function poll() {
    try {
      const res = await fetch('api/status', { cache: 'no-store' });
      render(await res.json());
    } catch (e) {
      render(null);
    }
  }

  function render(s) {
    lastStatus = s;
    if (!s) {
      serverWasDown = true;
      $('conn').textContent = '服务端不可达';
      $('conn').className = 'pill off';
      $('devinfo').textContent = '';
      overlay.textContent = '服务端不可达';
      overlay.classList.remove('hidden');
      return;
    }
    if (serverWasDown) {
      // 服务端重启过，旧的 MJPEG 连接已断，<img> 不会自己重连
      serverWasDown = false;
      reloadStream();
    }

    const d = s.device;
    const t = s.timelapse;
    const running = t.running;
    const connected = d.connected;

    // ---- 顶栏 ----
    $('conn').textContent = connected ? '设备在线' : '设备离线';
    $('conn').className = `pill ${connected ? 'on' : 'off'}`;
    $('devinfo').textContent = connected
      ? `${d.id || ''} · ${modeLabel(d)} · 预览 ${d.previewFps} fps · 最近数据 ${ago(d.lastSeenAt)}`
      : (d.lastError ? `上次错误：${d.lastError}` : '等待设备连接…');

    // ---- 按钮 ----
    $('btn-start').hidden = running;
    $('btn-stop').hidden = !running;
    $('interval').disabled = running;
    $('btn-preview').classList.toggle('active', !running && d.mode === 'preview');
    // 进行中：输入框显示实际运行的间隔；未进行：保留用户改过的值，否则跟随上次用的间隔
    if (running) {
      $('interval').value = t.intervalSec;
    } else if (document.activeElement !== $('interval') && !$('interval').dataset.touched) {
      $('interval').value = t.intervalSec || 60;
    }

    // ---- 画面覆盖层 ----
    let msg = '';
    if (!connected) {
      msg = running ? `设备离线 · 延时摄影已拍 ${t.count} 张，设备重连后继续` : '设备离线';
    } else if (d.mode === 'idle') {
      msg = '设备已连接，等待确认指令…';
    } else if (running && d.mode === 'capture') {
      msg = `延时摄影进行中 · 已拍 ${t.count} 张 · 每 ${t.intervalSec} 秒一张`;
    } else if (running) {
      msg = '正在切换到延时摄影…';
    }
    if (msg) {
      overlay.textContent = msg;
      overlay.classList.remove('hidden');
    } else {
      overlay.classList.add('hidden');
    }

    // ---- 延时摄影状态 ----
    const el = $('tl-status');
    if (!t.folder) {
      el.innerHTML = '<span class="muted">还没有拍摄过。设好间隔后点「开始延时摄影」。</span>';
    } else if (running) {
      el.innerHTML =
        `<div class="row"><span class="badge on">进行中</span><code>${escapeHtml(t.folder)}</code></div>` +
        `<div class="row">已拍 <b>${t.count}</b> 张 · 每 ${t.intervalSec} 秒一张</div>` +
        `<div class="row muted">开始于 ${time(t.startedAt)} · 上一张 ${ago(t.lastCaptureAt)}</div>`;
    } else {
      el.innerHTML =
        `<div class="row"><span class="badge">已停止</span><code>${escapeHtml(t.folder)}</code></div>` +
        `<div class="row">共 <b>${t.count}</b> 张 · 间隔 ${t.intervalSec} 秒</div>` +
        `<div class="row muted">${time(t.startedAt)} – ${time(t.stoppedAt)}</div>`;
    }

    // ---- 最新一张 ----
    if (t.latestUrl && t.latestUrl !== latestShown) {
      latestShown = t.latestUrl;
      $('latest-wrap').innerHTML =
        `<a href="${t.latestUrl}" target="_blank" rel="noopener">` +
        `<img src="${t.latestUrl}" alt="${escapeHtml(t.folder)} 第 ${t.count} 张"></a>` +
        `<div class="meta">${escapeHtml(t.folder)} / ${t.count}.jpg · ${time(t.lastCaptureAt)}</div>`;
    } else if (!t.latestUrl) {
      latestShown = null;
      $('latest-wrap').innerHTML = '<p class="muted">还没有照片</p>';
    }

    // ---- 最近记录（列表变化时才重绘），点进去是历史页的文件夹视图 ----
    const key = s.sessions.map((x) => `${x.folder}:${x.count}`).join('|');
    if (key !== sessionsShown) {
      sessionsShown = key;
      $('sessions').innerHTML = s.sessions.slice(0, 8).length
        ? s.sessions.slice(0, 8).map((x) =>
            `<li class="${x.folder === t.folder && running ? 'running' : ''}">` +
            `<a href="history.html?folder=${encodeURIComponent(x.folder)}"><code>${escapeHtml(x.folder)}</code></a>` +
            `<span>${x.count} 张</span></li>`
          ).join('')
        : '<li class="muted">暂无</li>';
    }
  }

  async function post(url, body) {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {}),
      });
    } catch (e) {
      alert('服务端不可达');
      return false;
    }
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      alert(err.error || `请求失败：HTTP ${res.status}`);
      return false;
    }
    await poll();
    return true;
  }

  $('btn-start').addEventListener('click', () => {
    const intervalSec = Number($('interval').value);
    if (!intervalSec || intervalSec <= 0) {
      alert('拍照间隔必须是正数');
      return;
    }
    delete $('interval').dataset.touched;
    post('api/timelapse/start', { intervalSec });
  });

  $('btn-stop').addEventListener('click', () => post('api/timelapse/stop'));

  $('btn-preview').addEventListener('click', () => {
    if (lastStatus && lastStatus.timelapse.running &&
        !confirm('延时摄影正在运行，切换到实时预览会停止拍摄。确定？')) {
      return;
    }
    post('api/preview');
  });

  $('btn-reload-stream').addEventListener('click', reloadStream);
  $('interval').addEventListener('input', () => { $('interval').dataset.touched = '1'; });

  reloadStream();
  poll();
  setInterval(poll, 2000);
  // 只刷新"xx 秒前"这类相对时间，不发请求
  setInterval(() => { if (lastStatus) render(lastStatus); }, 1000);
})();
