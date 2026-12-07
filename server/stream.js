'use strict';

const { EventEmitter } = require('events');

const BOUNDARY = 'frame';

/** 只保留最新一帧预览；有新帧时广播给所有正在看 /stream 的浏览器。 */
class PreviewHub extends EventEmitter {
  constructor(windowMs) {
    super();
    this.windowMs = windowMs;
    this.setMaxListeners(0); // 浏览器数量不定，不预警
    this.latest = null;
    this.latestAt = 0;
    this.frameTimes = [];
  }

  publish(jpeg) {
    // ws 传来的 Buffer 由库管理，复制一份自己持有
    this.latest = Buffer.from(jpeg);
    this.latestAt = Date.now();
    this.frameTimes.push(this.latestAt);
    this.prune();
    this.emit('frame', this.latest);
  }

  prune() {
    const cutoff = Date.now() - this.windowMs;
    while (this.frameTimes.length && this.frameTimes[0] < cutoff) this.frameTimes.shift();
  }

  /** 最近 windowMs 内的帧率（fps）；不足两帧时为 0 */
  fps() {
    this.prune();
    const t = this.frameTimes;
    if (t.length < 2) return 0;
    const span = t[t.length - 1] - t[0];
    return span > 0 ? ((t.length - 1) * 1000) / span : 0;
  }
}

/**
 * 浏览器用 <img src="/stream"> 直接看 MJPEG。
 * 连接建立时先发一次最新帧，之后每来一帧就推一帧；浏览器跟不上的帧直接丢弃。
 */
function mjpegHandler(hub) {
  return (req, res) => {
    res.writeHead(200, {
      'Content-Type': `multipart/x-mixed-replace; boundary=${BOUNDARY}`,
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      Pragma: 'no-cache',
      Connection: 'close',
      'Access-Control-Allow-Origin': '*',
    });

    let closed = false;
    let paused = false;

    const write = (jpeg) => {
      if (closed || paused) return;
      const head = Buffer.from(
        `--${BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`
      );
      const tail = Buffer.from('\r\n');
      const a = res.write(head);
      const b = res.write(jpeg);
      const c = res.write(tail);
      if (!(a && b && c)) {
        paused = true;
        res.once('drain', () => { paused = false; });
      }
    };

    const onFrame = (jpeg) => write(jpeg);
    hub.on('frame', onFrame);
    if (hub.latest) write(hub.latest);

    req.on('close', () => {
      closed = true;
      hub.removeListener('frame', onFrame);
      res.end();
    });
  };
}

module.exports = { PreviewHub, mjpegHandler };
