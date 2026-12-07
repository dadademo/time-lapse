# time-lapse

ESP32-CAM 延时摄影：设备连上服务端后**只等指令**，由服务端决定它「实时预览」还是「延时摄影拍摄」；服务端负责存储照片和给浏览器提供实时预览。

```
ESP32-CAM ──WebSocket /device──▶ 服务端 (Node, :4396) ──HTTP──▶ 浏览器看板 / 历史
   ▲          ◀── 指令 ──             │
   └── 预览帧 / 拍照帧 ──────────────┴──▶ data/timelapse/<年月日时分秒>/1.jpg 2.jpg 3.jpg …
```

## 目录

```
firmware/timelapse-cam/timelapse-cam.ino   ESP32-CAM 固件（Arduino）
server/index.js        HTTP 入口：看板、延时摄影/历史接口、MJPEG 预览流、静态照片
server/device.js       设备 WebSocket 通道：HELLO、按会话状态下发模式、收帧、心跳
server/timelapse.js    延时摄影会话：新建文件夹、顺序编号、持久化、历史、删除
server/stream.js       最新预览帧 + MJPEG 广播
server/public/         看板 index.html + 历史页 history.html（纯 HTML/JS，无构建步骤）
server/test/           集成测试（假设备跑通整条链路）、模拟设备 demo-device.js
```

## 服务端

需要 Node.js ≥ 16。

```powershell
cd server
npm install
npm start          # 端口 4396；启动时打印本机局域网 IP，填进固件
npm test           # 集成测试（不需要摄像头）
node test/demo-device.js   # 没有摄像头时，模拟一台 ESP32 推测试图，方便看页面
```

| 接口 | 说明 |
|---|---|
| `GET /` | 看板：实时画面、开始/停止延时摄影、最新一张、最近记录 |
| `GET /history.html` | 历史：所有文件夹 → 点进去看图 → 下载 ZIP / 删除 |
| `GET api/status` | 设备状态、当前延时摄影（张数、文件夹、最新一张）、历史列表 |
| `POST api/timelapse/start` | `{ "intervalSec": 60 }` 新建文件夹并开始；进行中返回 409 |
| `POST api/timelapse/stop` | 停止；停止后设备回到实时预览 |
| `POST api/preview` | 切到实时预览（进行中会先停止） |
| `GET api/sessions` | 历史列表：文件夹、张数、大小、是否进行中 |
| `GET api/sessions/<folder>` | 文件夹里的照片列表 |
| `GET api/sessions/<folder>/download` | 整个文件夹打成 ZIP 下载 |
| `DELETE api/sessions/<folder>` | 删除文件夹；进行中的不能删（409） |
| `stream` | MJPEG 实时预览 |
| `timelapse/<folder>/<n>.jpg` | 照片 |

**返回的所有 url 都是相对路径**（`timelapse/...`、`api/...`），页面里的请求也都是相对路径，所以同一套代码在内网 IP、外网域名、反向代理子路径下都能直接用。

## 照片怎么存

- 每次「开始延时摄影」新建 `server/data/timelapse/<年月日时分秒>/`，例如 `20261207175946`
- 文件夹里照片从 `1.jpg`、`2.jpg`、`3.jpg`… 顺序编号
- 当前会话状态存在 `server/data/state.json`：服务端重启会恢复，设备断线重连后自动继续，编号接着文件夹里的内容往下排
- 可用环境变量 `PORT`、`DATA_DIR` 覆盖端口和数据目录

## 固件

用 Arduino IDE 打开 `firmware/timelapse-cam/timelapse-cam.ino`：

1. **库**：库管理器安装 **WebSockets**（Markus Sattler，即 links2004/arduinoWebSockets）。
2. **板**：ESP32 板支持包（2.x 或 3.x），Board 选 *AI Thinker ESP32-CAM*；PSRAM 选 *Enabled*（没有 PSRAM 会自动退到 VGA）；Partition Scheme 选 *Huge APP*；CPU 240 MHz。
3. **改代码顶部写死的配置**：`WIFI_SSID`、`WIFI_PASSWORD`、`SERVER_HOST`、`SERVER_PORT`、`SERVER_PATH`，外网 https 再把 `SERVER_TLS` 改成 `true`。
4. 摄像头倒装的话把 `FLIP_IMAGE` 改成 `true`。

### 内网 / 外网两种部署

| | 内网 | 外网 |
|---|---|---|
| 固件 | `SERVER_HOST = "192.168.x.x"`，`SERVER_PORT = 4396`，`SERVER_PATH = "/device"`，`SERVER_TLS = false` | `SERVER_HOST = "你的域名"`，`SERVER_PORT = 443`，`SERVER_PATH = "/device"`（有子路径就写全，如 `/cam/device`），`SERVER_TLS = true` |
| 浏览器 | `http://192.168.x.x:4396/` | `https://你的域名/` |

外网需要在反向代理上转发 WebSocket（nginx：`proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection "upgrade";`），并且对 MJPEG 流关闭缓冲、放宽超时（`proxy_buffering off; proxy_read_timeout 3600s;`），否则实时画面会卡住。

## 协议

服务端 → 设备（文本）：

| 指令 | 含义 |
|---|---|
| `PREVIEW` | 实时预览：SVGA 800×600，约 5 fps 持续推流 |
| `CAPTURE <秒>` | 延时摄影：每隔 N 秒拍一张（OV5640 为 QSXGA，OV2640 为 UXGA），立即拍第一张 |

设备 → 服务端：

| 消息 | 含义 |
|---|---|
| `HELLO <MAC>` | 就绪，等服务端下发模式 |
| `OK PREVIEW` / `OK CAPTURE <秒>` | 已切换 |
| `ERR ...` | 出错 |
| 二进制：`0x01` + JPEG | 预览帧（只用于实时预览，不落盘） |
| 二进制：`0x02` + JPEG | 拍照帧（存入当前文件夹） |

## 说明

- 一次只支持一台设备；新设备接入会把旧连接顶掉。
- 服务端每 15 秒 ping 一次设备，一个周期没回 pong 就断开让它重连，避免 WiFi 不稳时"假在线"。
- 设备同一时间只做一件事：延时摄影进行中没有实时画面，看板用张数和最新一张代替。
- **没有登录鉴权**：能打开页面的人就能开始/停止/删除。内网用没问题，放外网请在反向代理层加认证。
