(() => {
  'use strict';

  // 历史页：不带 ?folder= 列出所有文件夹；带 ?folder=<名称> 显示该文件夹的照片。
  // 所有请求都是相对路径，内网 IP / 外网域名 / 反向代理子路径都能直接用。

  const $ = (id) => document.getElementById(id);
  const folder = new URLSearchParams(location.search).get('folder');

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtSize = (n) => {
    if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
    if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
    if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`;
    return `${n} B`;
  };
  const fmtTime = (ts) => (ts ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : '—');
  const folderLink = (f) => `history.html?folder=${encodeURIComponent(f)}`;

  async function fetchJson(url, init) {
    const res = await fetch(url, init);
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || `HTTP ${res.status}`);
    }
    return res.json();
  }

  const describe = (s) =>
    `${fmtTime(s.startedAt)} 开始${s.intervalSec ? ` · 间隔 ${s.intervalSec} 秒` : ''}`;

  function badge(running) {
    return running ? '<span class="badge on">进行中</span>' : '';
  }

  function actionsHtml(s) {
    return `<a class="btn" href="${folderLink(s.folder)}">查看</a>` +
      `<a class="btn" href="api/sessions/${s.folder}/download" download>下载 ZIP</a>` +
      `<button class="btn danger" type="button" data-del="${s.folder}"${s.running ? ' disabled title="进行中，先停止才能删除"' : ''}>删除</button>`;
  }

  async function deleteFolder(name, count) {
    if (!confirm(`删除文件夹 ${name}（${count} 张照片）？删除后无法恢复。`)) return false;
    try {
      await fetchJson(`api/sessions/${encodeURIComponent(name)}`, { method: 'DELETE' });
      return true;
    } catch (e) {
      alert(e.message);
      return false;
    }
  }

  // ---------------- 列表视图 ----------------

  async function renderList() {
    const data = await fetchJson('api/sessions');
    $('title').textContent = `历史记录（${data.sessions.length}）`;
    $('meta').textContent = '每个文件夹是一次延时摄影，照片按 1、2、3… 编号。';
    $('actions').innerHTML = '';
    $('back').hidden = true;
    $('grid').innerHTML = '';
    $('grid').dataset.key = '';
    if (!data.sessions.length) {
      $('view').innerHTML = '<p class="muted">还没有任何延时摄影。<a href="index.html">去看板开始一个 ›</a></p>';
      return;
    }
    $('view').innerHTML = '<div class="cards">' + data.sessions.map((s) =>
      `<div class="scard${s.running ? ' running' : ''}">` +
      `<div class="scard-head"><a class="folder" href="${folderLink(s.folder)}"><code>${esc(s.folder)}</code></a>${badge(s.running)}</div>` +
      `<div class="muted">${describe(s)}</div>` +
      `<div><b>${s.count}</b> 张 · ${fmtSize(s.sizeBytes)}</div>` +
      `<div class="scard-actions">${actionsHtml(s)}</div>` +
      `</div>`
    ).join('') + '</div>';
  }

  // ---------------- 文件夹视图 ----------------

  let currentPhotos = [];

  async function renderDetail() {
    let s;
    try {
      s = await fetchJson(`api/sessions/${encodeURIComponent(folder)}`);
    } catch (e) {
      $('title').textContent = '文件夹不存在';
      $('meta').textContent = '';
      $('actions').innerHTML = '';
      $('view').innerHTML = `<p class="muted">${esc(e.message)}。</p>`;
      return;
    }
    $('back').hidden = false;
    $('view').innerHTML = '';
    $('title').innerHTML = `<code>${esc(s.folder)}</code>${badge(s.running)}`;
    $('meta').innerHTML = `${describe(s)} · <b>${s.count}</b> 张 · ${fmtSize(s.sizeBytes)}`;
    $('actions').innerHTML =
      `<a class="btn" href="api/sessions/${s.folder}/download" download>下载整个文件夹（ZIP）</a>` +
      `<button class="btn danger" type="button" id="btn-del"${s.running ? ' disabled title="进行中，先停止才能删除"' : ''}>删除</button>`;

    currentPhotos = s.photos;
    const grid = $('grid');
    const key = s.photos.map((p) => p.name).join('|');
    if (grid.dataset.key !== key) {
      grid.dataset.key = key;
      grid.innerHTML = s.photos.length
        ? s.photos.map((p, i) =>
            `<a class="thumb" href="${p.url}" data-i="${i}">` +
            `<img src="${p.url}" loading="lazy" alt="${esc(p.name)}"><span>${p.index}</span></a>`
          ).join('')
        : '<p class="muted">这个文件夹还没有照片。</p>';
    }
  }

  // ---------------- 大图浏览 ----------------

  let lbIndex = -1;

  function lbShow(i) {
    if (!currentPhotos.length) return;
    lbIndex = (i + currentPhotos.length) % currentPhotos.length;
    const p = currentPhotos[lbIndex];
    $('lb-img').src = p.url;
    $('lb-cap').textContent = `${p.index} / ${currentPhotos.length} · ${p.name} · ${fmtSize(p.size)}`;
    $('lightbox').hidden = false;
  }

  function lbClose() {
    $('lightbox').hidden = true;
    $('lb-img').src = '';
    lbIndex = -1;
  }

  // ---------------- 事件 ----------------

  document.addEventListener('click', (e) => {
    const del = e.target.closest('[data-del]');
    if (del) {
      const card = del.closest('.scard');
      const count = card ? Number((card.querySelector('b') || {}).textContent || 0) : 0;
      deleteFolder(del.dataset.del, count).then((ok) => { if (ok) renderList().catch(showError); });
      return;
    }
    if (e.target.closest('#btn-del')) {
      deleteFolder(folder, currentPhotos.length).then((ok) => { if (ok) location.href = 'history.html'; });
      return;
    }
    const thumb = e.target.closest('.thumb');
    if (thumb) {
      e.preventDefault();
      lbShow(Number(thumb.dataset.i));
    }
  });

  $('lb-close').addEventListener('click', lbClose);
  $('lb-prev').addEventListener('click', () => lbShow(lbIndex - 1));
  $('lb-next').addEventListener('click', () => lbShow(lbIndex + 1));
  $('lightbox').addEventListener('click', (e) => { if (e.target === $('lightbox')) lbClose(); });
  document.addEventListener('keydown', (e) => {
    if ($('lightbox').hidden) return;
    if (e.key === 'Escape') lbClose();
    else if (e.key === 'ArrowLeft') lbShow(lbIndex - 1);
    else if (e.key === 'ArrowRight') lbShow(lbIndex + 1);
  });

  function showError(e) {
    $('view').innerHTML = `<p class="muted">加载失败：${esc(e.message)}</p>`;
  }

  // ---------------- 启动：3 秒刷新一次，进行中的会话张数会实时增长 ----------------

  const render = () => (folder ? renderDetail() : renderList()).catch(showError);
  render();
  setInterval(render, 3000);
})();
