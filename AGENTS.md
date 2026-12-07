# AGENTS.md

给 AI 编码代理的项目说明；只记录从源码核实过的事实，代码变动时请同步更新。

## 项目概览

ESP32-CAM 延时摄影，v2 架构（旧的 Vue 看板 + HTTP 上传 + ffmpeg/邮件版本已整体删除，可在 git 历史查看）：

- **固件** `firmware/timelapse-cam/timelapse-cam.ino` —— ESP32 + OV2640/OV5640（AI-Thinker 引脚），通过 **WebSocket 长连接** 接到服务端 `/device`，连上后发 `HELLO` 然后**只等指令**。收到 `PREVIEW` 推低分辨率流，收到 `CAPTURE <秒>` 定时拍高分辨率照片。服务端地址写死在文件顶部；`SERVER_TLS=true` 时走 `beginSSL` + `setInsecure()`。
- **服务端** `server/` —— Node.js ≥ 16，CommonJS，依赖 `express` + `ws` + `archiver`。两个功能：存照片、给浏览器实时预览（MJPEG）。
- **看板 + 历史页** `server/public/` —— 纯 HTML/JS/CSS，无构建步骤，`express.static` 直接托管。**所有 URL 都是相对路径**（`api/status`、`stream`、`timelapse/...`），接口返回的 url 也不带前导斜杠；内网 IP、外网域名、反向代理子路径通用。新增任何请求/链接都必须保持相对。

## 核心概念：延时摄影会话

- 每次「开始」= 新建 `data/timelapse/<YYYYMMDDHHmmss>/`，照片 `1.jpg`、`2.jpg`…（同一秒重复开始加 `-2` 后缀）。
- 当前会话状态在 `data/state.json`（`running / folder / intervalSec / stoppedAt`）；重启后恢复，`count` 以文件夹内容为准，设备重连后编号接着排。
- 设备模式由会话状态推导：`running ? CAPTURE n : PREVIEW`。没有 idle 指令；停止 = 回到预览。
- 停止后仍在途的一帧归入刚才的文件夹（不丢数据）。进行中的文件夹不能删（409）；删掉当前会话文件夹后看板的"上次记录"回退到最近的历史会话。

## 目录

| 路径 | 作用 |
|---|---|
| `server/index.js` | 路由：`api/status`、`api/timelapse/start|stop`、`api/preview`、`api/sessions[...]`（列表/详情/ZIP 下载/DELETE）、`stream`、静态资源 |
| `server/timelapse.js` | `Timelapse` 类：init 扫描+恢复、start/stop/saveCapture/remove/photos/folderStats/status/list；`FOLDER_RE` 同时是路径穿越防护 |
| `server/device.js` | 设备通道：HELLO 处理、`modeCommand()`/`pushMode()`、帧类型分派、心跳、单设备替换 |
| `server/stream.js` | `PreviewHub`（只留最新一帧 + 帧率统计）和 MJPEG handler（背压时丢帧） |
| `server/config.js` | 端口 4396、数据目录、设备路径、帧上限、间隔范围 |
| `server/public/index.html + app.js` | 看板 |
| `server/public/history.html + history.js` | 历史页：`?folder=` 有值是文件夹视图（缩略图 + 大图浏览），否则是列表 |
| `server/test/integration.js` | 集成测试，59 项断言，含服务端重启恢复 |
| `server/test/demo-device.js` | 模拟 ESP32（推 `fixtures/test-frame.jpg`），没有硬件时调试页面用 |

## 常用命令

```powershell
cd server; npm install; npm start     # 端口 4396，启动时打印局域网 IP 供填进固件
cd server; npm test                   # 集成测试，不需要摄像头
cd server; node test/demo-device.js   # 模拟设备
```

- 测试用 `TEST_PORT=4399`、`DATA_DIR=server/test/.test-data`，结束后自动删除（`KEEP_TEST_DATA=1` 保留）。测试里的 `request()` 会给相对路径补前导斜杠。
- 固件在本机**无法编译**（没有 arduino-cli）。改 `.ino` 只能对照 links2004/arduinoWebSockets 的 API 人工核对，最终回复要说明"未经编译验证"。
- Node 本机是 v16：**不要用**全局 `fetch`（16.x 需 flag）、`structuredClone`、`Array.prototype.at`。
- 无头 Edge 截图验证页面时，`--headless=new --window-size` 有 ~500px 最小宽度假象，要用 DevTools 协议的 `Emulation.setDeviceMetricsOverride` 做真实视口。

## 协议（改任一端都要同步另一端）

服务端 → 设备，文本：`PREVIEW` | `CAPTURE <秒>`
设备 → 服务端：`HELLO <MAC>` | `OK PREVIEW` | `OK CAPTURE <秒>` | `ERR ...`
设备 → 服务端，二进制：**第 1 字节是类型**，`0x01` 预览帧（只广播不落盘）、`0x02` 拍照帧（落盘），其后是 JPEG。服务端用 `data[0]` / `data.subarray(1)` 拆包，并校验 `FF D8 FF` 头。
设备每次连接（含重连）都从 idle 开始，收到 `HELLO` 后服务端立刻下发当前模式指令。**没变化不发指令**（幂等 stop 不补发 PREVIEW），否则设备会收到多余指令。

## 设计约束与坑

1. **`saveCapture()` 的编号必须在第一个 `await` 之前确定**（`++count`），并发帧才不会撞名。
2. **`/api/status` 的 `mode` 在不在线时统一报 `offline`**：关闭握手期间 `readyState` 先离开 OPEN、`close` 事件晚几毫秒。
3. **`ws` v8 的 message 回调签名是 `(data, isBinary)`**，`data` 是 Buffer；`PreviewHub.publish` 会 `Buffer.from` 复制一份自己持有。
4. **MJPEG 只保留最新一帧**，浏览器跟不上（`res.write` 返回 false）就丢帧直到 `drain`。
5. **心跳**用 ws README 的 `isAlive` 模式：每 15 s ping，下一个周期仍未 pong 则 `terminate()`。
6. **单设备**：新连接到来时对旧连接 `close(4000)`；旧连接的 `close` 事件通过 `device.ws !== ws` 判断忽略。
7. **ZIP 下载**用 `archiver`，`zlib.level 0`（JPEG 已压缩），zip 内带顶层文件夹；`req.on('close')` 时 `archive.abort()`。
8. **CSS**：很多类自己设了 `display`，会盖掉 UA 的 `[hidden]`，文件顶部有 `[hidden]{display:none!important}` 兜底——新加带 `hidden` 切换的元素不用再单独处理。
9. **固件 `loop()` 里不能出现 `delay(秒)`**；拍照间隔用 `millis()` 调度。大帧用 `ps_malloc`；`fb_location`/`grab_mode` 用 `#if ESP_ARDUINO_VERSION_MAJOR >= 2` 保护；`.ino` 函数不要加 `static`。
10. **不要加回来**：设置持久化到别处、视频合成、邮件、登录鉴权、相册以外的功能——用户明确要求只保留存储 + 预览 + 延时摄影 + 历史。

## 代码风格

- `server/`：CommonJS，`'use strict'`，2 空格，单引号，分号；中文注释和日志；每个模块顶部一句话说明职责。
- 页面：IIFE + `'use strict'`，无框架，`fetch` 轮询（看板 2 s、历史 3 s）；相对 URL；`escapeHtml` 用于插入 HTML 的动态文本。
- 固件：Arduino C++，中文注释，`Serial` 115200；可调参数全部是文件顶部的 `const`。
