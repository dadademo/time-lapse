'use strict';

const path = require('path');

module.exports = Object.freeze({
  // 浏览器和 ESP32 都通过这个端口访问；可用环境变量 PORT 覆盖
  port: Number(process.env.PORT) || 4396,
  // 数据目录：timelapse/<年月日时分秒>/ 存每次延时摄影的照片，state.json 存当前会话状态；可用环境变量 DATA_DIR 覆盖
  dataDir: process.env.DATA_DIR || path.join(__dirname, 'data'),
  publicDir: path.join(__dirname, 'public'),
  // ESP32 连接的 WebSocket 路径
  devicePath: '/device',
  // 统计预览帧率的时间窗口（毫秒）
  fpsWindowMs: 5000,
  // 服务端向设备发 ping 的间隔；连续一个周期没收到 pong 就断开
  heartbeatMs: 15000,
  // 允许的拍照间隔范围（秒）
  minIntervalSec: 1,
  maxIntervalSec: 86400,
  // 单帧上限：QSXGA JPEG 一般不超过 1 MB，这里放宽到 4 MB
  maxFrameBytes: 4 * 1024 * 1024,
});
