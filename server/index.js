'use strict';

const http = require('http');
const os = require('os');
const path = require('path');
const archiver = require('archiver');
const express = require('express');
const config = require('./config');
const { Timelapse } = require('./timelapse');
const { PreviewHub, mjpegHandler } = require('./stream');
const attachDevice = require('./device');

const log = (...args) => console.log(new Date().toLocaleTimeString('zh-CN', { hour12: false }), ...args);

function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const ni of list || []) {
      if (ni.family === 'IPv4' && !ni.internal) out.push({ ip: ni.address, name });
    }
  }
  // 虚拟网卡（VPN / WSL / Hyper-V）也在这里；把最常见的家用网段排到前面，方便填进固件
  const rank = (ip) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : ip.startsWith('172.') ? 2 : 3);
  return out.sort((a, b) => rank(a.ip) - rank(b.ip));
}

async function main() {
  const hub = new PreviewHub(config.fpsWindowMs);
  const timelapse = new Timelapse({
    root: path.join(config.dataDir, 'timelapse'),
    stateFile: path.join(config.dataDir, 'state.json'),
    minIntervalSec: config.minIntervalSec,
    maxIntervalSec: config.maxIntervalSec,
    log,
  });
  await timelapse.init();
  const startedAt = Date.now();

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json());

  let device = null;

  // ---- 给看板用的接口 ----

  app.get('/api/status', (req, res) => {
    const d = device.device;
    // 关闭握手期间 readyState 先离开 OPEN、close 事件晚几毫秒才到；mode 跟 connected 保持一致
    const connected = device.isConnected();
    res.json({
      device: {
        connected,
        id: d.id,
        mode: connected ? d.mode : 'offline',
        intervalSec: d.intervalSec,
        lastError: d.lastError,
        connectedAt: d.connectedAt,
        lastSeenAt: d.lastSeenAt,
        previewFps: Number(hub.fps().toFixed(1)),
        previewFrames: d.previewFrames,
        captureFrames: d.captureFrames,
      },
      timelapse: timelapse.status(),
      sessions: timelapse.list(),
      server: { startedAt },
    });
  });

  // 开始一次延时摄影：{ intervalSec: 60 } → 新建文件夹，设备开始定时拍照
  app.post('/api/timelapse/start', async (req, res) => {
    const result = await timelapse.start((req.body || {}).intervalSec);
    if (!result.ok) return res.status(result.status).json({ error: result.error });
    const sent = device.pushMode();
    res.json({ ok: true, sent, timelapse: timelapse.status() });
  });

  // 停止延时摄影；停止后设备回到实时预览。本来就没在进行时不向设备补发指令
  app.post('/api/timelapse/stop', async (req, res) => {
    const result = await timelapse.stop();
    const sent = result.changed ? device.pushMode() : true;
    res.json({ ok: true, sent, timelapse: timelapse.status() });
  });

  // 切到实时预览。设备同一时间只能做一件事，所以如果延时摄影在进行中会先停止它（看板会先确认）
  app.post('/api/preview', async (req, res) => {
    await timelapse.stop();
    const sent = device.pushMode();
    res.json({ ok: true, sent, timelapse: timelapse.status() });
  });

  // 最新一帧预览的静态图（不想开 MJPEG 流时可以轮询这个）
  app.get('/api/preview/latest.jpg', (req, res) => {
    if (!hub.latest) return res.status(404).end('no preview frame yet');
    res.set('Cache-Control', 'no-store');
    res.type('jpg').send(hub.latest);
  });

  // 实时预览：<img src="stream">
  app.get('/stream', mjpegHandler(hub));

  // ---- 历史记录页用的接口。所有返回的 url 都是相对路径，内网 / 外网域名 / 子路径部署都能直接用 ----

  app.get('/api/sessions', async (req, res, next) => {
    try {
      const out = [];
      for (const s of timelapse.list()) {
        const st = await timelapse.folderStats(s.folder);
        out.push({
          ...s,
          running: timelapse.running() && s.folder === timelapse.status().folder,
          sizeBytes: st ? st.sizeBytes : 0,
        });
      }
      res.json({ sessions: out, root: 'timelapse' });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/sessions/:folder', async (req, res, next) => {
    try {
      const photos = await timelapse.photos(req.params.folder);
      if (!photos) return res.status(404).json({ error: '文件夹不存在' });
      const s = timelapse.list().find((x) => x.folder === req.params.folder);
      res.json({
        folder: req.params.folder,
        startedAt: s ? s.startedAt : null,
        intervalSec: s ? s.intervalSec : null,
        running: timelapse.running() && timelapse.status().folder === req.params.folder,
        count: photos.length,
        sizeBytes: photos.reduce((n, p) => n + p.size, 0),
        photos,
      });
    } catch (err) {
      next(err);
    }
  });

  // 整个文件夹打包下载：<folder>/1.jpg、2.jpg…（JPEG 已压缩，zip 用 store 模式只打包不再压缩）
  app.get('/api/sessions/:folder/download', (req, res) => {
    const { folder } = req.params;
    if (!timelapse.has(folder)) return res.status(404).json({ error: '文件夹不存在' });
    res.attachment(`${folder}.zip`);
    const archive = archiver('zip', { zlib: { level: 0 } });
    archive.on('error', (err) => {
      log(`打包 ${folder} 失败：${err.message}`);
      res.destroy(err);
    });
    archive.pipe(res);
    req.on('close', () => archive.abort());
    archive.directory(timelapse.dirOf(folder), folder);
    archive.finalize();
  });

  app.delete('/api/sessions/:folder', async (req, res) => {
    const result = await timelapse.remove(req.params.folder);
    if (!result.ok) return res.status(result.status).json({ error: result.error });
    res.json({ ok: true, timelapse: timelapse.status() });
  });

  // ---- 静态资源 ----

  // 照片：/timelapse/<年月日时分秒>/<n>.jpg；路径唯一，可以长缓存
  app.use('/timelapse', express.static(timelapse.root, { index: false, maxAge: '1d', immutable: true }));
  app.use(express.static(config.publicDir));

  app.use((req, res) => res.status(404).json({ error: 'not found' }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'invalid JSON body' });
    }
    console.error(err);
    res.status(500).json({ error: String((err && err.message) || err) });
  });

  // ---- 启动 ----

  const server = http.createServer(app);
  device = attachDevice({ server, config, timelapse, hub, log });

  server.listen(config.port, () => {
    log(`服务端已启动，端口 ${config.port}`);
    for (const { ip, name } of lanAddresses()) {
      log(`  看板：      http://${ip}:${config.port}/   （网卡 ${name}）`);
      log(`  固件里写：  SERVER_HOST = "${ip}"  SERVER_PORT = ${config.port}`);
    }
    log(`  照片目录：  ${timelapse.root}`);
    if (timelapse.running()) log(`  延时摄影进行中：${timelapse.status().folder}，设备连上后继续`);
  });

  const shutdown = async () => {
    log('正在关闭…');
    device.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
