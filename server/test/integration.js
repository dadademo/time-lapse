'use strict';

/**
 * 集成测试：用一个"假 ESP32"（ws 客户端）跑通整条链路。
 *
 * 覆盖：HELLO 后下发默认模式 → 开始/停止延时摄影与文件夹编号 → 服务端重启后恢复会话、设备重连继续 →
 *      非法帧被拒 → 预览帧进入 MJPEG 流 → 参数校验 → 看板页面 → 多设备 → 断线状态。
 *
 * 运行：npm test        （KEEP_TEST_DATA=1 保留 server/test/.test-data 以便查看）
 */

const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const PORT = Number(process.env.TEST_PORT) || 4399;
const DATA_DIR = path.join(__dirname, '.test-data');
const TL_DIR = path.join(DATA_DIR, 'timelapse');
const BASE = `http://127.0.0.1:${PORT}`;
const JPEG = fs.readFileSync(path.join(__dirname, 'fixtures', 'test-frame.jpg'));

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : `   <- ${detail}`}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function request(method, urlPath, body) {
  // 接口返回的是相对路径（不带前导斜杠）；这里模拟浏览器的解析，补上根斜杠
  const p = urlPath.startsWith('/') ? urlPath : `/${urlPath}`;
  return new Promise((resolve, reject) => {
    const req = http.request(
      `${BASE}${p}`,
      { method, headers: body ? { 'Content-Type': 'application/json' } : {} },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const type = res.headers['content-type'] || '';
          let json = null;
          let text = null;
          if (type.includes('application/json')) {
            try { json = JSON.parse(buf.toString('utf8')); } catch (e) { json = null; }
          } else if (/text|javascript/.test(type)) {
            text = buf.toString('utf8');
          }
          resolve({ status: res.statusCode, headers: res.headers, buf, json, text });
        });
      }
    );
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

async function waitFor(fn, timeoutMs, label) {
  const start = Date.now();
  let lastErr = null;
  while (Date.now() - start < timeoutMs) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
    }
    await sleep(100);
  }
  throw new Error(`等待超时：${label}${lastErr ? `（${lastErr.message}）` : ''}`);
}

const status = async () => (await request('GET', '/api/status')).json;

/** 启动一个服务端实例并等它就绪 */
async function startServer() {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR },
    stdio: 'inherit',
  });
  child.on('exit', (code) => {
    if (code !== null && code !== 0) console.error(`[test] server exited with code ${code}`);
  });
  await waitFor(() => request('GET', '/api/status'), 8000, '服务端启动');
  return child;
}

async function stopServer(child) {
  if (!child || child.exitCode !== null) return;
  child.kill();
  await Promise.race([new Promise((r) => child.once('exit', r)), sleep(3000)]);
}

/** 把 /stream 读一段时间后断开，返回响应头和累积的正文 */
function readStreamFor(ms) {
  return new Promise((resolve, reject) => {
    const req = http.get(`${BASE}/stream`, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      setTimeout(() => {
        res.destroy();
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
      }, ms);
    });
    req.on('error', reject);
  });
}

function countOccurrences(haystack, needle) {
  let n = 0;
  let i = 0;
  while ((i = haystack.indexOf(needle, i)) !== -1) {
    n += 1;
    i += needle.length;
  }
  return n;
}

/** 假设备：带消息队列的 ws 客户端 */
class FakeDevice {
  constructor() {
    this.ws = new WebSocket(`ws://127.0.0.1:${PORT}/device`);
    this.queue = [];
    this.waiters = [];
    this.closed = new Promise((r) => this.ws.on('close', r));
    this.ws.on('message', (data, isBinary) => {
      const msg = { data, isBinary };
      const w = this.waiters.shift();
      if (w) w(msg);
      else this.queue.push(msg);
    });
  }

  opened() {
    return new Promise((res, rej) => {
      this.ws.once('open', res);
      this.ws.once('error', rej);
    });
  }

  nextText(timeoutMs = 2000) {
    return new Promise((res, rej) => {
      let timer;
      const deliver = (msg) => {
        clearTimeout(timer);
        const i = this.waiters.indexOf(deliver);
        if (i !== -1) this.waiters.splice(i, 1);   // 超时后不能留在队列里吞消息
        if (msg.isBinary) rej(new Error('期望文本消息，收到二进制'));
        else res(msg.data.toString());
      };
      timer = setTimeout(() => {
        const i = this.waiters.indexOf(deliver);
        if (i !== -1) this.waiters.splice(i, 1);
        rej(new Error('等待文本消息超时'));
      }, timeoutMs);
      const msg = this.queue.shift();
      if (msg) deliver(msg);
      else this.waiters.push(deliver);
    });
  }

  sendFrame(type, jpeg = JPEG) {
    this.ws.send(Buffer.concat([Buffer.from([type]), jpeg]), { binary: true });
  }

  close() {
    this.ws.close();
  }
}

async function connectDevice(id) {
  const dev = new FakeDevice();
  await dev.opened();
  dev.ws.send(`HELLO ${id}`);
  const cmd = await dev.nextText();
  return { dev, cmd };
}

function filesIn(folder) {
  return fs.existsSync(path.join(TL_DIR, folder))
    ? fs.readdirSync(path.join(TL_DIR, folder)).sort((a, b) => Number(a.split('.')[0]) - Number(b.split('.')[0]))
    : [];
}

async function main() {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });

  let server = null;
  const devices = [];
  try {
    server = await startServer();

    // ---- 初始状态 ----
    let s = await status();
    check('服务启动：设备离线，没有延时摄影，历史为空', s.device.connected === false && s.timelapse.running === false && s.timelapse.folder === null && s.sessions.length === 0, JSON.stringify(s.timelapse));
    check('GET / 看板包含「开始延时摄影」按钮', (await request('GET', '/')).text.includes('开始延时摄影'));

    // ---- 设备连接、HELLO → 默认预览 ----
    let d1 = await connectDevice('AA:BB:CC:DD:EE:FF');
    devices.push(d1.dev);
    check('HELLO 后收到默认模式 PREVIEW', d1.cmd === 'PREVIEW', d1.cmd);
    d1.dev.ws.send('OK PREVIEW');
    await waitFor(async () => { if ((await status()).device.mode !== 'preview') throw new Error('mode'); }, 2000, '设备确认 preview');

    // ---- 开始延时摄影 ----
    let r = await request('POST', '/api/timelapse/start', { intervalSec: 3 });
    check('POST /api/timelapse/start {3s} → 200 且已下发', r.status === 200 && r.json.ok && r.json.sent === true, `${r.status} ${JSON.stringify(r.json)}`);
    const cmd1 = await d1.dev.nextText();
    check('设备收到 CAPTURE 3', cmd1 === 'CAPTURE 3', cmd1);
    d1.dev.ws.send('OK CAPTURE 3');
    s = await status();
    const folder1 = s.timelapse.folder;
    check('新建文件夹名 = 年月日时分秒（14 位）', /^\d{14}(-\d+)?$/.test(folder1) && fs.existsSync(path.join(TL_DIR, folder1)), folder1);
    check('会话状态：running、间隔 3、count 0', s.timelapse.running && s.timelapse.intervalSec === 3 && s.timelapse.count === 0 && s.timelapse.latestUrl === null, JSON.stringify(s.timelapse));
    check('历史列表含新会话', s.sessions.length === 1 && s.sessions[0].folder === folder1, JSON.stringify(s.sessions));

    // 进行中再次开始 → 409
    r = await request('POST', '/api/timelapse/start', { intervalSec: 5 });
    check('进行中再次开始 → 409', r.status === 409 && r.json.error, `${r.status} ${JSON.stringify(r.json)}`);
    await d1.dev.nextText().catch(() => {}); // 不应收到新指令；保险起见清空队列

    // ---- 拍照帧：1.jpg、2.jpg、3.jpg ----
    d1.dev.sendFrame(0x02);
    await waitFor(async () => { if ((await status()).timelapse.count !== 1) throw new Error('count'); }, 3000, '第 1 张落盘');
    d1.dev.sendFrame(0x02);
    d1.dev.sendFrame(0x02);
    await waitFor(async () => { if ((await status()).timelapse.count !== 3) throw new Error('count'); }, 3000, '第 2、3 张落盘');
    check('照片按 1.jpg、2.jpg、3.jpg 顺序编号', JSON.stringify(filesIn(folder1)) === JSON.stringify(['1.jpg', '2.jpg', '3.jpg']), JSON.stringify(filesIn(folder1)));
    s = await status();
    check('latestUrl（相对路径）指向第 3 张', s.timelapse.latestUrl === `timelapse/${folder1}/3.jpg`, s.timelapse.latestUrl);
    const file = await request('GET', s.timelapse.latestUrl);
    check('GET /timelapse/<folder>/3.jpg 返回原始字节', file.status === 200 && file.buf.equals(JPEG) && file.headers['content-type'].includes('image/jpeg'), `${file.status} ${file.headers['content-type']}`);
    check('磁盘上的 2.jpg 与发送字节一致', fs.readFileSync(path.join(TL_DIR, folder1, '2.jpg')).equals(JPEG));
    check('目录索引不可访问', (await request('GET', `/timelapse/${folder1}/`)).status === 404);

    // ---- 非法帧 ----
    d1.dev.ws.send(Buffer.from([0x02, 0x00, 0x01, 0x02]), { binary: true });
    const err = await d1.dev.nextText();
    check('非 JPEG 帧被拒绝并回复 ERR', err.startsWith('ERR'), err);
    check('非法帧未被存储', filesIn(folder1).length === 3);

    // ---- 停止 ----
    r = await request('POST', '/api/timelapse/stop', {});
    const cmdStop = await d1.dev.nextText();
    check('停止后设备收到 PREVIEW', r.status === 200 && cmdStop === 'PREVIEW', cmdStop);
    s = await status();
    check('会话状态：已停止、stoppedAt 有值、count 3', s.timelapse.running === false && s.timelapse.stoppedAt > 0 && s.timelapse.count === 3, JSON.stringify(s.timelapse));
    d1.dev.ws.send('OK PREVIEW');
    check('停止是幂等的', (await request('POST', '/api/timelapse/stop', {})).status === 200);

    // 在途的一帧归入刚才的文件夹
    d1.dev.sendFrame(0x02);
    await waitFor(async () => { if ((await status()).timelapse.count !== 4) throw new Error('count'); }, 3000, '在途帧落盘');
    check('停止后到达的在途帧存为 4.jpg，不丢数据', JSON.stringify(filesIn(folder1)) === JSON.stringify(['1.jpg', '2.jpg', '3.jpg', '4.jpg']), JSON.stringify(filesIn(folder1)));

    // ---- 再次开始：新文件夹、从 1 重新编号 ----
    await sleep(1100); // 保证跨过同一秒
    r = await request('POST', '/api/timelapse/start', { intervalSec: 0.4 });
    const cmd2 = await d1.dev.nextText();
    check('再次开始：intervalSec 0.4 四舍五入并夹到最小值 1', r.status === 200 && r.json.timelapse.intervalSec === 1 && cmd2 === 'CAPTURE 1', `${JSON.stringify(r.json)} ${cmd2}`);
    d1.dev.ws.send('OK CAPTURE 1');
    s = await status();
    const folder2 = s.timelapse.folder;
    check('新文件夹与上一个不同', folder2 !== folder1 && /^\d{14}(-\d+)?$/.test(folder2), `${folder1} vs ${folder2}`);
    check('新会话 count 从 0 开始', s.timelapse.count === 0 && s.timelapse.running);
    d1.dev.sendFrame(0x02);
    await waitFor(async () => { if ((await status()).timelapse.count !== 1) throw new Error('count'); }, 3000, '新会话第 1 张');
    check('新会话照片从 1.jpg 重新编号', JSON.stringify(filesIn(folder2)) === JSON.stringify(['1.jpg']), JSON.stringify(filesIn(folder2)));
    check('上一个文件夹保持不变', filesIn(folder1).length === 4);
    s = await status();
    check('历史列表：新的在前，张数正确', s.sessions.length === 2 && s.sessions[0].folder === folder2 && s.sessions[0].count === 1 && s.sessions[1].folder === folder1 && s.sessions[1].count === 4, JSON.stringify(s.sessions));
    check('状态持久化到 state.json', JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'state.json'), 'utf8')).folder === folder2);

    // ---- 服务端重启：会话恢复，设备重连继续 ----
    const before = s.timelapse.folder;
    await stopServer(server);
    server = await startServer();
    s = await status();
    check('重启后恢复进行中的会话', s.timelapse.running && s.timelapse.folder === before && s.timelapse.count === 1 && s.sessions.length === 2, JSON.stringify(s.timelapse));
    check('重启后 /timelapse 静态照片仍可访问', (await request('GET', `/timelapse/${folder1}/4.jpg`)).status === 200);
    const d2 = await connectDevice('AA:BB:CC:DD:EE:FF');
    devices.push(d2.dev);
    check('设备重连后直接收到 CAPTURE 1（继续拍摄）', d2.cmd === 'CAPTURE 1', d2.cmd);
    d2.dev.sendFrame(0x02);
    await waitFor(async () => { if ((await status()).timelapse.count !== 2) throw new Error('count'); }, 3000, '重连后第 2 张');
    check('重连后编号接着文件夹内容继续 → 2.jpg', JSON.stringify(filesIn(folder2)) === JSON.stringify(['1.jpg', '2.jpg']), JSON.stringify(filesIn(folder2)));

    // ---- 切到实时预览会停止延时摄影 ----
    r = await request('POST', '/api/preview', {});
    const cmdP = await d2.dev.nextText();
    check('POST /api/preview 停止延时摄影并下发 PREVIEW', r.status === 200 && r.json.timelapse.running === false && cmdP === 'PREVIEW', `${JSON.stringify(r.json.timelapse)} ${cmdP}`);
    d2.dev.ws.send('OK PREVIEW');

    // ---- 预览帧 + MJPEG ----
    const streamP = readStreamFor(1500);
    await sleep(200);
    for (let i = 0; i < 12; i++) {
      d2.dev.sendFrame(0x01);
      await sleep(50);
    }
    const stream = await streamP;
    check('/stream 返回 multipart/x-mixed-replace', stream.status === 200 && /multipart\/x-mixed-replace;.*boundary=frame/.test(stream.headers['content-type']), String(stream.headers['content-type']));
    check('/stream 推送了全部 12 帧预览', countOccurrences(stream.body, JPEG) === 12, `frames=${countOccurrences(stream.body, JPEG)}`);
    const latestJpg = await request('GET', '/api/preview/latest.jpg');
    check('/api/preview/latest.jpg 返回最新预览帧', latestJpg.status === 200 && latestJpg.buf.equals(JPEG));
    s = await status();
    check('/api/status 显示预览帧数与帧率', s.device.previewFrames === 12 && s.device.previewFps > 0, JSON.stringify({ frames: s.device.previewFrames, fps: s.device.previewFps }));
    check('预览帧不会被存成照片', filesIn(folder2).length === 2);

    // ---- 历史接口：列表 / 详情 / 下载 / 删除 ----
    s = await status();
    check('latestUrl 是相对路径，不带前导斜杠（内外网/子路径通用）', typeof s.timelapse.latestUrl === 'string' && !s.timelapse.latestUrl.startsWith('/'), String(s.timelapse.latestUrl));
    r = await request('GET', '/api/sessions');
    const list = r.json.sessions;
    check('GET /api/sessions 列出所有文件夹及总大小', r.status === 200 && list.length === 2 && list[0].folder === folder2 && list[0].running === false && list[0].sizeBytes === 2 * JPEG.length && list[1].folder === folder1 && list[1].sizeBytes === 4 * JPEG.length, JSON.stringify(list));
    r = await request('GET', `/api/sessions/${folder1}`);
    check('GET /api/sessions/<folder> 返回按编号排序的照片与相对 url', r.status === 200 && r.json.count === 4 && r.json.photos.map((p) => p.name).join(',') === '1.jpg,2.jpg,3.jpg,4.jpg' && r.json.photos[2].url === `timelapse/${folder1}/3.jpg`, JSON.stringify(r.json.photos));
    r = await request('GET', '/api/sessions/..%2F..%2Fetc');
    check('非法/越界文件夹名 → 404', r.status === 404, `${r.status} ${r.text}`);
    r = await request('GET', `/api/sessions/${folder1}/download`);
    check('下载 ZIP：attachment、PK 头、含顶层文件夹和 4 个文件', r.status === 200 && /attachment/.test(r.headers['content-disposition']) && r.headers['content-disposition'].includes(`${folder1}.zip`) && r.buf.slice(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) && [1, 2, 3, 4].every((n) => r.buf.includes(Buffer.from(`${folder1}/${n}.jpg`))) && r.buf.includes(JPEG), `${r.status} ${r.headers['content-disposition']} ${r.buf.length}B`);

    // 进行中的不能删
    await request('POST', '/api/timelapse/start', { intervalSec: 5 });
    await d2.dev.nextText();
    d2.dev.ws.send('OK CAPTURE 5');
    const folder3 = (await status()).timelapse.folder;
    r = await request('DELETE', `/api/sessions/${folder3}`);
    check('删除进行中的文件夹 → 409', r.status === 409 && /进行中/.test(r.json.error), `${r.status} ${r.text}`);

    // 删除已停止的
    r = await request('DELETE', `/api/sessions/${folder1}`);
    check('删除已停止的文件夹', r.status === 200 && r.json.ok && !fs.existsSync(path.join(TL_DIR, folder1)), `${r.status} ${r.text}`);
    s = await status();
    check('删除后历史列表更新，进行中的不受影响', s.sessions.length === 2 && s.sessions[0].folder === folder3 && s.sessions[1].folder === folder2 && s.timelapse.folder === folder3 && s.timelapse.running, JSON.stringify(s.sessions));
    r = await request('DELETE', `/api/sessions/${folder1}`);
    check('再次删除同一文件夹 → 404', r.status === 404, String(r.status));

    // 停止后删掉"当前会话"文件夹 → 看板上的上次记录回退到最近的历史会话
    await request('POST', '/api/timelapse/stop', {});
    await d2.dev.nextText().catch(() => {});
    r = await request('DELETE', `/api/sessions/${folder3}`);
    s = r.json.timelapse;
    check('删掉当前会话文件夹后，看板的"上次延时摄影"回退到最近的会话', r.status === 200 && s.running === false && s.folder === folder2 && s.count === 2, JSON.stringify(s));
    check('state.json 同步为回退后的会话', JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'state.json'), 'utf8')).folder === folder2);
    await request('DELETE', `/api/sessions/${folder2}`);
    s = await status();
    check('全部删光后：历史为空、看板显示未拍摄过', s.sessions.length === 0 && s.timelapse.folder === null && s.timelapse.latestUrl === null, JSON.stringify(s.timelapse));
    check('历史页 GET /history.html 可访问', (await request('GET', '/history.html')).text.includes('history.js'));

    // ---- 参数校验 ----
    r = await request('POST', '/api/timelapse/start', { intervalSec: 0 });
    check('intervalSec=0 → 400', r.status === 400, String(r.status));
    r = await request('POST', '/api/timelapse/start', { intervalSec: 'abc' });
    check('intervalSec 非数字 → 400', r.status === 400, String(r.status));
    r = await request('POST', '/api/timelapse/start', { intervalSec: 99999999 });
    check('intervalSec 夹到最大值 86400', r.status === 200 && r.json.timelapse.intervalSec === 86400, JSON.stringify(r.json.timelapse));
    await request('POST', '/api/timelapse/stop', {});
    d2.dev.nextText().catch(() => {});

    // ---- 页面：所有资源引用都是相对路径 ----
    const page = await request('GET', '/');
    check('GET / 看板页面，脚本/样式/导航均为相对引用', page.status === 200 && page.headers['content-type'].includes('text/html') && page.text.includes('停止延时摄影') && page.text.includes('src="app.js"') && page.text.includes('href="history.html"') && !/src="\/|href="\//.test(page.text), String(page.status));
    const appjs = await request('GET', '/app.js');
    check('GET /app.js 可访问且不含绝对路径请求', appjs.status === 200 && !/fetch\(['"]\/|src=`\/|['"]\/(api|stream|timelapse)\//.test(appjs.text), String(appjs.status));
    const nf = await request('GET', '/nope');
    check('未知路径 → 404 JSON', nf.status === 404 && nf.json && nf.json.error === 'not found');

    // ---- 第二台设备顶掉第一台 ----
    const d3 = new FakeDevice();
    devices.push(d3);
    await d3.opened();
    await Promise.race([d2.dev.closed, sleep(3000).then(() => { throw new Error('旧设备未被关闭'); })]);
    check('第二台设备接入时旧连接被服务端关闭', true);
    d3.ws.send('HELLO SECOND');
    const cmd3 = await d3.nextText();
    check('新设备 HELLO 后收到当前模式 PREVIEW', cmd3 === 'PREVIEW', cmd3);

    // ---- 断开 ----
    d3.close();
    await waitFor(async () => { s = await status(); if (s.device.connected) throw new Error('仍在线'); }, 3000, '设备断开');
    check('设备断开后 /api/status 显示离线，会话信息保留', s.device.connected === false && s.device.mode === 'offline' && s.sessions.length === 1, JSON.stringify(s.sessions));
  } catch (e) {
    check('测试执行未抛异常', false, e.stack || e.message);
  } finally {
    for (const d of devices) d.close();
    await stopServer(server);
    if (process.env.KEEP_TEST_DATA !== '1') {
      fs.rmSync(DATA_DIR, { recursive: true, force: true });
    } else {
      console.log(`[test] 测试数据保留在 ${DATA_DIR}`);
    }
  }

  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}

main();
