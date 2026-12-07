'use strict';

/**
 * 假 ESP32：没有摄像头时用它调试看板。
 *
 * 像真固件一样工作：连到 /device → 发 HELLO → 等指令 →
 *   PREVIEW        每 200 ms 推一帧预览帧（0x01）
 *   CAPTURE <秒>   立刻发一张拍照帧（0x02），之后每 <秒> 秒一张
 * 图片固定用 test/fixtures/test-frame.jpg。
 *
 * 用法：node test/demo-device.js [ws://127.0.0.1:4396/device]
 */

const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const URL = process.argv[2] || 'ws://127.0.0.1:4396/device';
const JPEG = fs.readFileSync(path.join(__dirname, 'fixtures', 'test-frame.jpg'));
const PREVIEW = 0x01;
const CAPTURE = 0x02;
const ID = `DEMO-${process.pid}`;

let ws = null;
let mode = 'idle';
let intervalMs = 0;
let timer = null;

function sendFrame(type) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(Buffer.concat([Buffer.from([type]), JPEG]), { binary: true });
  }
}

function reschedule() {
  clearInterval(timer);
  timer = null;
  if (mode === 'preview') timer = setInterval(() => sendFrame(PREVIEW), 200);
  else if (mode === 'capture') timer = setInterval(() => sendFrame(CAPTURE), intervalMs);
}

function connect() {
  ws = new WebSocket(URL);
  ws.on('open', () => {
    mode = 'idle';
    console.log(`[demo] connected, HELLO ${ID}`);
    ws.send(`HELLO ${ID}`);
  });
  ws.on('message', (data) => {
    const text = data.toString().trim();
    console.log(`[demo] cmd: ${text}`);
    if (text === 'PREVIEW') {
      mode = 'preview';
      reschedule();
      ws.send('OK PREVIEW');
    } else if (text.startsWith('CAPTURE')) {
      intervalMs = Number(text.slice(7)) * 1000;
      mode = 'capture';
      reschedule();
      sendFrame(CAPTURE);
      ws.send(`OK CAPTURE ${intervalMs / 1000}`);
    }
  });
  ws.on('close', () => {
    clearInterval(timer);
    console.log('[demo] closed, retry in 3s');
    setTimeout(connect, 3000);
  });
  ws.on('error', (e) => console.log(`[demo] error: ${e.message}`));
}

connect();
