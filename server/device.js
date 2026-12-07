'use strict';

const { WebSocketServer, WebSocket } = require('ws');

// 二进制帧的第 1 个字节：帧类型，后面全是 JPEG
const FRAME_PREVIEW = 0x01;
const FRAME_CAPTURE = 0x02;

function isJpeg(buf) {
  return buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

/**
 * 设备通道。ESP32 连到 config.devicePath 后：
 *   设备 → 服务端  "HELLO <id>"                      设备就绪，等指令
 *   服务端 → 设备  "PREVIEW" | "CAPTURE <秒>"         工作模式，由延时摄影会话状态推导
 *   设备 → 服务端  "OK PREVIEW" | "OK CAPTURE <秒>" | "ERR ..."
 *   设备 → 服务端  二进制 [类型字节][JPEG]            预览帧 / 拍照帧
 *
 * 设备永远不自己决定模式：每次连上来都是 idle，直到收到服务端指令。
 */
function attachDevice({ server, config, timelapse, hub, log }) {
  const wss = new WebSocketServer({
    server,
    path: config.devicePath,
    maxPayload: config.maxFrameBytes,
  });

  const device = {
    ws: null,
    id: null,
    connectedAt: null,
    lastSeenAt: null,
    mode: 'idle', // idle | preview | capture | offline
    intervalSec: null,
    lastError: null,
    previewFrames: 0,
    captureFrames: 0,
  };

  function isConnected() {
    return !!device.ws && device.ws.readyState === WebSocket.OPEN;
  }

  function send(text) {
    if (!isConnected()) return false;
    device.ws.send(text);
    return true;
  }

  /** 当前应该让设备做什么：有进行中的延时摄影就拍照，否则预览 */
  function modeCommand() {
    return timelapse.running() ? `CAPTURE ${timelapse.intervalSec()}` : 'PREVIEW';
  }

  /** 把当前模式推给设备；设备离线时返回 false（状态已记住，设备上线后自动下发） */
  function pushMode() {
    return send(modeCommand());
  }

  async function onMessage(ws, data, isBinary) {
    device.lastSeenAt = Date.now();

    if (isBinary) {
      if (data.length < 3) return;
      const type = data[0];
      const jpeg = data.subarray(1);
      if (!isJpeg(jpeg)) {
        log(`设备发来非 JPEG 数据（${jpeg.length} 字节），已忽略`);
        ws.send('ERR bad frame');
        return;
      }
      if (type === FRAME_PREVIEW) {
        device.previewFrames += 1;
        hub.publish(jpeg);
      } else if (type === FRAME_CAPTURE) {
        device.captureFrames += 1;
        const saved = await timelapse.saveCapture(jpeg);
        if (saved) log(`收到照片 ${jpeg.length} 字节 → ${saved.folder}/${saved.index}.jpg`);
      } else {
        log(`未知帧类型 0x${type.toString(16).padStart(2, '0')}，已忽略`);
      }
      return;
    }

    const text = data.toString('utf8').trim();
    if (text.startsWith('HELLO')) {
      device.id = text.slice(5).trim() || 'unknown';
      log(`设备 ${device.id} 就绪，下发指令：${modeCommand()}`);
      pushMode();
      return;
    }
    if (text === 'OK PREVIEW') {
      device.mode = 'preview';
      device.intervalSec = null;
      device.lastError = null;
      return;
    }
    const capture = /^OK CAPTURE (\d+)$/.exec(text);
    if (capture) {
      device.mode = 'capture';
      device.intervalSec = Number(capture[1]);
      device.lastError = null;
      return;
    }
    if (text.startsWith('ERR')) {
      device.lastError = text;
      log(`设备报告错误：${text}`);
      return;
    }
    log(`设备消息：${text}`);
  }

  wss.on('connection', (ws, req) => {
    if (device.ws && device.ws.readyState === WebSocket.OPEN) {
      log('第二台设备接入，关闭旧连接');
      device.ws.close(4000, 'replaced by a new connection');
    }
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('message', (data, isBinary) => {
      onMessage(ws, data, isBinary).catch((err) => log(`处理设备消息失败：${err.message}`));
    });
    ws.on('close', () => {
      if (device.ws !== ws) return;
      log(`设备 ${device.id || ''} 已断开`);
      device.ws = null;
      device.connectedAt = null;
      device.mode = 'offline';
    });
    ws.on('error', (err) => log(`设备连接错误：${err.message}`));

    device.ws = ws;
    device.id = null;
    device.connectedAt = Date.now();
    device.lastSeenAt = Date.now();
    device.mode = 'idle';
    device.intervalSec = null;
    device.lastError = null;
    device.previewFrames = 0;
    device.captureFrames = 0;
    log(`设备接入：${req.socket.remoteAddress}，等待 HELLO`);
  });

  // 心跳：WiFi 不稳时避免"假在线"。一个周期没回 pong 就强制断开，让设备重连。
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, config.heartbeatMs);

  function close() {
    clearInterval(heartbeat);
    for (const ws of wss.clients) ws.close(1001, 'server shutting down');
    wss.close();
  }

  return { device, isConnected, modeCommand, pushMode, close };
}

module.exports = attachDevice;
module.exports.FRAME_PREVIEW = FRAME_PREVIEW;
module.exports.FRAME_CAPTURE = FRAME_CAPTURE;
