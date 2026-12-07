'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const pad = (n, w = 2) => String(n).padStart(w, '0');

/** 合法的文件夹名：年月日时分秒 14 位数字，同一秒重复开始时带 -2、-3 后缀。也用于防止路径穿越。 */
const FOLDER_RE = /^(\d{14})(-\d+)?$/;
const PHOTO_RE = /^(\d+)\.jpg$/;

/** 文件夹名 = 年月日时分秒，例如 20261207174930 */
function folderNameFor(d) {
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  );
}

/** 从文件夹名还原开始时间（毫秒） */
function startedAtFromName(folder) {
  const m = FOLDER_RE.exec(folder || '');
  if (!m) return null;
  const s = m[1];
  const [y, mo, d, h, mi, sec] = [s.slice(0, 4), s.slice(4, 6), s.slice(6, 8), s.slice(8, 10), s.slice(10, 12), s.slice(12, 14)].map(Number);
  return new Date(y, mo - 1, d, h, mi, sec).getTime();
}

/**
 * 延时摄影会话。
 *
 * - 每次「开始延时摄影」= 一个文件夹 data/timelapse/<年月日时分秒>/，照片从 1.jpg 顺序编号
 * - 当前会话状态持久化在 data/state.json：服务端重启后恢复，count 以文件夹里的文件数为准
 * - 历史会话列表在启动时扫描一次，之后在内存里维护
 */
class Timelapse {
  constructor({ root, stateFile, minIntervalSec, maxIntervalSec, log }) {
    this.root = root;
    this.stateFile = stateFile;
    this.min = minIntervalSec;
    this.max = maxIntervalSec;
    this.log = log;
    /** @type {{ running: boolean, folder: string, intervalSec: number, stoppedAt: number|null, count: number, lastCaptureAt: number|null } | null} */
    this.session = null;
    /** @type {Map<string, { folder: string, count: number, intervalSec: number|null }>} */
    this.sessions = new Map();
  }

  async init() {
    await fsp.mkdir(this.root, { recursive: true });

    for (const name of (await fsp.readdir(this.root)).sort().reverse()) {
      const dir = path.join(this.root, name);
      if (!(await fsp.stat(dir)).isDirectory() || !FOLDER_RE.test(name)) continue;
      const count = (await fsp.readdir(dir)).filter((f) => PHOTO_RE.test(f)).length;
      this.sessions.set(name, { folder: name, count, intervalSec: null });
    }

    let saved = null;
    try {
      saved = JSON.parse(await fsp.readFile(this.stateFile, 'utf8'));
    } catch (e) {
      saved = null;
    }
    if (saved && saved.folder && this.sessions.has(saved.folder)) {
      const info = this.sessions.get(saved.folder);
      this.session = {
        running: !!saved.running,
        folder: saved.folder,
        intervalSec: Number(saved.intervalSec) || null,
        stoppedAt: saved.stoppedAt || null,
        count: info.count,
        lastCaptureAt: null,
      };
      info.intervalSec = this.session.intervalSec;
      if (this.session.running) {
        this.log(`恢复未完成的延时摄影：${saved.folder}，已拍 ${info.count} 张`);
      }
    }
  }

  running() {
    return !!(this.session && this.session.running);
  }

  intervalSec() {
    return this.session ? this.session.intervalSec : null;
  }

  has(folder) {
    return this.sessions.has(folder);
  }

  dirOf(folder) {
    return path.join(this.root, folder);
  }

  /** 开始一次新的延时摄影。返回 { ok, status?, error? } */
  async start(intervalSec) {
    const n = Number(intervalSec);
    if (!Number.isFinite(n) || n <= 0) {
      return { ok: false, status: 400, error: 'intervalSec 必须是正数（秒）' };
    }
    if (this.running()) {
      return { ok: false, status: 409, error: '延时摄影已在进行中，请先停止' };
    }
    const interval = Math.min(this.max, Math.max(this.min, Math.round(n)));

    // 新建文件夹；同一秒内重复开始则加 -2、-3 后缀
    const now = new Date();
    let folder = folderNameFor(now);
    for (let i = 2; this.sessions.has(folder) || fs.existsSync(this.dirOf(folder)); i++) {
      folder = `${folderNameFor(now)}-${i}`;
    }
    await fsp.mkdir(this.dirOf(folder));

    this.session = { running: true, folder, intervalSec: interval, stoppedAt: null, count: 0, lastCaptureAt: null };
    this.sessions.set(folder, { folder, count: 0, intervalSec: interval });
    await this.persist();
    this.log(`开始延时摄影：${folder}，每 ${interval} 秒一张`);
    return { ok: true };
  }

  /** 停止当前延时摄影。没在进行时也返回 ok（幂等）。 */
  async stop() {
    if (!this.running()) return { ok: true, changed: false };
    this.session.running = false;
    this.session.stoppedAt = Date.now();
    await this.persist();
    this.log(`停止延时摄影：${this.session.folder}，共 ${this.session.count} 张`);
    return { ok: true, changed: true };
  }

  async persist() {
    const s = this.session || {};
    const tmp = `${this.stateFile}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify({
      running: !!s.running,
      folder: s.folder || null,
      intervalSec: s.intervalSec ?? null,
      stoppedAt: s.stoppedAt ?? null,
    }, null, 2));
    await fsp.rename(tmp, this.stateFile);
  }

  /**
   * 收到一张拍照帧，存为 <folder>/<count+1>.jpg，返回 { folder, index, file }。
   * 停止后仍在途的一帧会归入刚才的文件夹，不丢数据；从未开始过则丢弃。
   */
  async saveCapture(jpeg) {
    if (!this.session) {
      this.log('收到拍照帧但从未开始过延时摄影，已丢弃');
      return null;
    }
    // 编号在第一个 await 之前确定：并发到达时同步段不会交错，不会撞名
    this.session.count += 1;
    const index = this.session.count;
    const { folder } = this.session;
    const file = path.join(this.dirOf(folder), `${index}.jpg`);
    await fsp.writeFile(file, jpeg);
    this.session.lastCaptureAt = Date.now();
    const info = this.sessions.get(folder);
    if (info) info.count = Math.max(info.count, index);
    if (!this.running()) this.log(`延时摄影已停止，收到一张在途照片 → ${folder}/${index}.jpg`);
    return { folder, index, file };
  }

  /** 删除一个会话文件夹。进行中的不能删。返回 { ok, status?, error? } */
  async remove(folder) {
    if (!FOLDER_RE.test(folder || '') || !this.sessions.has(folder)) {
      return { ok: false, status: 404, error: '文件夹不存在' };
    }
    if (this.running() && this.session.folder === folder) {
      return { ok: false, status: 409, error: '延时摄影进行中，请先停止再删除' };
    }
    await fsp.rm(this.dirOf(folder), { recursive: true, force: true });
    this.sessions.delete(folder);
    this.log(`已删除 ${folder}`);
    if (this.session && this.session.folder === folder) {
      // 看板上的"上次延时摄影"退到最近的一个历史会话
      const newest = this.list()[0];
      this.session = newest
        ? { running: false, folder: newest.folder, intervalSec: newest.intervalSec, stoppedAt: null, count: newest.count, lastCaptureAt: null }
        : null;
      await this.persist();
    }
    return { ok: true };
  }

  /** 文件夹里按编号排好的照片：[{ index, name, url, size }]。url 是相对路径，内外网/子路径部署都能用 */
  async photos(folder) {
    if (!this.sessions.has(folder)) return null;
    const dir = this.dirOf(folder);
    const out = [];
    for (const name of await fsp.readdir(dir)) {
      const m = PHOTO_RE.exec(name);
      if (!m) continue;
      const st = await fsp.stat(path.join(dir, name));
      out.push({ index: Number(m[1]), name, url: `timelapse/${folder}/${name}`, size: st.size });
    }
    return out.sort((a, b) => a.index - b.index);
  }

  /** 某个文件夹的照片数和总字节数 */
  async folderStats(folder) {
    const photos = await this.photos(folder);
    return photos ? { count: photos.length, sizeBytes: photos.reduce((n, p) => n + p.size, 0) } : null;
  }

  status() {
    const empty = { running: false, folder: null, intervalSec: null, count: 0, startedAt: null, stoppedAt: null, lastCaptureAt: null, latestUrl: null };
    if (!this.session) return empty;
    const s = this.session;
    return {
      running: s.running,
      folder: s.folder,
      intervalSec: s.intervalSec,
      count: s.count,
      startedAt: startedAtFromName(s.folder),
      stoppedAt: s.stoppedAt,
      lastCaptureAt: s.lastCaptureAt,
      latestUrl: s.count > 0 ? `timelapse/${s.folder}/${s.count}.jpg` : null,
    };
  }

  /** 历史会话，新的在前 */
  list() {
    return [...this.sessions.values()]
      .sort((a, b) => (a.folder < b.folder ? 1 : -1))
      .map((s) => ({ folder: s.folder, count: s.count, intervalSec: s.intervalSec, startedAt: startedAtFromName(s.folder) }));
  }
}

module.exports = { Timelapse, folderNameFor, FOLDER_RE };
