/*
 * timelapse-cam —— ESP32-CAM 客户端
 *
 * 工作方式：
 *   1. 连上 WiFi 后与服务器建立 WebSocket 长连接（地址写死在下方）。
 *   2. 连接成功后发送 "HELLO <MAC>"，然后原地等待，自己不决定工作模式。
 *   3. 服务器随时可以下发：
 *        PREVIEW          实时预览：低分辨率持续推流
 *        CAPTURE <秒>     拍照上传：每隔 <秒> 秒拍一张高分辨率照片
 *   4. 二进制帧格式：1 字节类型 + JPEG。0x01 = 预览帧，0x02 = 拍照帧。
 *   5. 断线后每 5 秒自动重连；重连后回到 idle，再次等待指令。
 *
 * 依赖：
 *   - ESP32 板支持包（esp32 by Espressif，2.x 或 3.x）
 *   - 库管理器安装 "WebSockets"（Markus Sattler，即 links2004/arduinoWebSockets）
 *
 * Arduino IDE 设置（AI Thinker ESP32-CAM）：
 *   Tools → Board: "AI Thinker ESP32-CAM"
 *   Tools → PSRAM: "Enabled"（没有 PSRAM 时代码会自动退到 VGA）
 *   Tools → Partition Scheme: "Huge APP (3MB No OTA/1MB SPIFFS)"
 *   Tools → CPU Frequency: "240MHz"
 */

#include <Arduino.h>
#include <stdarg.h>
#include <WiFi.h>
#include <WebSocketsClient.h>
#include "esp_camera.h"

// ======================= 必改：服务端地址写死在这里 =======================
const char *WIFI_SSID     = "YOUR_WIFI_SSID";
const char *WIFI_PASSWORD = "YOUR_WIFI_PASSWORD";

// 运行 server 的电脑的局域网 IP（服务端启动时会打印），ESP32 必须和它在同一网段。
// 外网部署：SERVER_HOST 填域名，SERVER_PORT 填 80/443，SERVER_PATH 填反向代理后的完整路径（含子路径前缀）。
const char *SERVER_HOST = "192.168.0.104";
const uint16_t SERVER_PORT = 4396;
const char *SERVER_PATH = "/device";   // WebSocket 路径，和 server/config.js 的 devicePath 一致
// 外网走 https 时反向代理通常只提供 wss://，这里改成 true（TLS 在 ESP32 上比较吃内存，内网保持 false）
const bool SERVER_TLS = false;

// ======================= 可调参数 =======================
const uint32_t WIFI_TIMEOUT_MS      = 20000;  // 开机连 WiFi 超过这个时间就重启
const uint32_t WIFI_DOWN_RESTART_MS = 60000;  // 运行中 WiFi 掉线超过这个时间就重启
const uint32_t RECONNECT_MS         = 5000;   // WebSocket 断线重连间隔

const framesize_t PREVIEW_FRAMESIZE  = FRAMESIZE_SVGA;  // 800x600，预览用
const int       PREVIEW_QUALITY      = 12;              // 越大压缩越狠、越模糊
const uint32_t  PREVIEW_INTERVAL_MS  = 200;             // 预览目标间隔，约 5 fps

const int       CAPTURE_QUALITY      = 10;              // 拍照质量，越小越清晰、文件越大
const uint32_t  MIN_CAPTURE_INTERVAL_S = 1;

const bool      FLIP_IMAGE           = false;           // 摄像头倒着装时改成 true

// ======================= AI-Thinker 模块引脚 =======================
#define PWDN_GPIO_NUM     32
#define RESET_GPIO_NUM    -1
#define XCLK_GPIO_NUM      0
#define SIOD_GPIO_NUM     26
#define SIOC_GPIO_NUM     27
#define Y9_GPIO_NUM       35
#define Y8_GPIO_NUM       34
#define Y7_GPIO_NUM       39
#define Y6_GPIO_NUM       36
#define Y5_GPIO_NUM       21
#define Y4_GPIO_NUM       19
#define Y3_GPIO_NUM       18
#define Y2_GPIO_NUM        5
#define VSYNC_GPIO_NUM    25
#define HREF_GPIO_NUM     23
#define PCLK_GPIO_NUM     22

// ======================= 协议常量 =======================
static const uint8_t FRAME_PREVIEW = 0x01;
static const uint8_t FRAME_CAPTURE = 0x02;

// ======================= 全局状态 =======================
enum DeviceMode : uint8_t { MODE_IDLE, MODE_PREVIEW, MODE_CAPTURE };

WebSocketsClient webSocket;
static camera_config_t cam;                 // 静态存储，自动零初始化
static framesize_t   captureFramesize = FRAMESIZE_UXGA;
static bool          hasPsram = false;

static DeviceMode deviceMode     = MODE_IDLE;   // 没收到指令前什么都不做
static uint32_t    captureIntervalMs = 60000;
static bool        wsConnected   = false;
static uint32_t    lastFrameMs   = 0;
static uint32_t    lastCaptureMs = 0;
static uint32_t    wifiDownSince = 0;

// ---------------------------------------------------------------- 工具

void sendText(const char *fmt, ...) {
  char buf[96];
  va_list args;
  va_start(args, fmt);
  vsnprintf(buf, sizeof(buf), fmt, args);
  va_end(args);
  webSocket.sendTXT(buf);
}

// ---------------------------------------------------------------- 摄像头

bool cameraInit() {
  cam.ledc_timer   = LEDC_TIMER_0;
  cam.ledc_channel = LEDC_CHANNEL_0;
  cam.pin_pwdn     = PWDN_GPIO_NUM;
  cam.pin_reset    = RESET_GPIO_NUM;
  cam.pin_xclk     = XCLK_GPIO_NUM;
  cam.pin_sscb_sda = SIOD_GPIO_NUM;
  cam.pin_sscb_scl = SIOC_GPIO_NUM;
  cam.pin_d7 = Y9_GPIO_NUM;
  cam.pin_d6 = Y8_GPIO_NUM;
  cam.pin_d5 = Y7_GPIO_NUM;
  cam.pin_d4 = Y6_GPIO_NUM;
  cam.pin_d3 = Y5_GPIO_NUM;
  cam.pin_d2 = Y4_GPIO_NUM;
  cam.pin_d1 = Y3_GPIO_NUM;
  cam.pin_d0 = Y2_GPIO_NUM;
  cam.pin_vsync = VSYNC_GPIO_NUM;
  cam.pin_href  = HREF_GPIO_NUM;
  cam.pin_pclk  = PCLK_GPIO_NUM;
  cam.xclk_freq_hz = 20000000;
  cam.pixel_format = PIXFORMAT_JPEG;
  cam.frame_size   = PREVIEW_FRAMESIZE;
  cam.jpeg_quality = PREVIEW_QUALITY;
  cam.fb_count     = 1;
#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 2
  cam.grab_mode  = CAMERA_GRAB_LATEST;
  cam.fb_location = CAMERA_FB_IN_DRAM;
#endif

  hasPsram = psramFound();
  if (hasPsram) {
    cam.fb_count = 2;                       // 双缓冲，推流更顺
#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 2
    cam.fb_location = CAMERA_FB_IN_PSRAM;   // 大分辨率帧缓冲必须放 PSRAM
#endif
  } else {
    cam.frame_size = FRAMESIZE_VGA;         // 没有 PSRAM 时大图放不下
    cam.fb_count   = 1;
  }

  esp_err_t err = esp_camera_init(&cam);
  if (err != ESP_OK) {
    Serial.printf("[cam] init failed: 0x%x\n", err);
    return false;
  }
  sensor_t *s = esp_camera_sensor_get();
  if (!s) {
    Serial.println("[cam] sensor_get failed");
    return false;
  }
  captureFramesize = (s->id.PID == OV5640_PID) ? FRAMESIZE_QSXGA : FRAMESIZE_UXGA;
  if (!hasPsram) captureFramesize = FRAMESIZE_VGA;
  s->set_vflip(s, FLIP_IMAGE ? 1 : 0);
  Serial.printf("[cam] ok  PID=0x%x  psram=%s  preview=%d  capture=%d\n",
                s->id.PID, hasPsram ? "yes" : "no", PREVIEW_FRAMESIZE, captureFramesize);
  return true;
}

bool applyFramesize(framesize_t fs, int quality) {
  sensor_t *s = esp_camera_sensor_get();
  if (!s) return false;
  if (s->set_framesize(s, fs) != 0) {
    Serial.println("[cam] set_framesize failed");
    return false;
  }
  s->set_quality(s, quality);
  s->set_vflip(s, FLIP_IMAGE ? 1 : 0);      // 改分辨率后重新应用翻转，防止被复位
  // 切换后的第一帧可能还是旧尺寸，丢掉
  camera_fb_t *fb = esp_camera_fb_get();
  if (fb) esp_camera_fb_return(fb);
  return true;
}

// 抓一帧，加上类型字节后通过 WebSocket 发出；返回是否发送成功
bool sendFrame(uint8_t type) {
  camera_fb_t *fb = esp_camera_fb_get();
  if (!fb) {
    Serial.println("[cam] fb_get failed");
    return false;
  }
  bool ok = false;
  const size_t total = fb->len + 1;
  // QSXGA 的 JPEG 可能有几百 KB，内部 RAM 不一定够，优先放 PSRAM
  uint8_t *buf = hasPsram ? (uint8_t *)ps_malloc(total) : (uint8_t *)malloc(total);
  if (buf) {
    buf[0] = type;
    memcpy(buf + 1, fb->buf, fb->len);
    ok = webSocket.sendBIN(buf, total);
    free(buf);
  } else {
    Serial.println("[mem] frame buffer alloc failed");
  }
  esp_camera_fb_return(fb);
  return ok;
}

// ---------------------------------------------------------------- 指令

void handleCommand(const char *cmd, size_t len) {
  while (len && *cmd == ' ') {
    cmd++;
    len--;
  }

  if (len >= 7 && strncmp(cmd, "PREVIEW", 7) == 0) {
    if (applyFramesize(PREVIEW_FRAMESIZE, PREVIEW_QUALITY)) {
      deviceMode = MODE_PREVIEW;
      lastFrameMs = 0;                       // 立刻开始推流
      Serial.println("[mode] preview");
      sendText("OK PREVIEW");
    } else {
      sendText("ERR preview framesize");
    }
    return;
  }

  if (len >= 7 && strncmp(cmd, "CAPTURE", 7) == 0) {
    long sec = strtol(cmd + 7, nullptr, 10);
    if (sec < (long)MIN_CAPTURE_INTERVAL_S) sec = MIN_CAPTURE_INTERVAL_S;
    if (applyFramesize(captureFramesize, CAPTURE_QUALITY)) {
      captureIntervalMs = (uint32_t)sec * 1000UL;
      deviceMode = MODE_CAPTURE;
      lastCaptureMs = millis() - captureIntervalMs;   // 立刻拍第一张
      Serial.printf("[mode] capture every %ld s\n", sec);
      sendText("OK CAPTURE %ld", sec);
    } else {
      sendText("ERR capture framesize");
    }
    return;
  }

  sendText("ERR unknown command");
}

void onWebSocketEvent(WStype_t type, uint8_t *payload, size_t length) {
  switch (type) {
    case WStype_CONNECTED:
      wsConnected = true;
      deviceMode = MODE_IDLE;                // 等服务端下发模式
      Serial.println("[ws] connected, waiting for commands");
      sendText("HELLO %s", WiFi.macAddress().c_str());
      break;

    case WStype_DISCONNECTED:
      wsConnected = false;
      deviceMode = MODE_IDLE;                // 断线即停，重连后重新等指令
      Serial.println("[ws] disconnected");
      break;

    case WStype_TEXT: {
      char cmd[64];
      size_t n = length;
      if (n > sizeof(cmd) - 1) n = sizeof(cmd) - 1;
      memcpy(cmd, payload, n);               // 自己拷一份并补 '\0'，不依赖库的终止符
      cmd[n] = '\0';
      Serial.printf("[ws] cmd: %s\n", cmd);
      handleCommand(cmd, n);
      break;
    }

    default:
      break;
  }
}

// ---------------------------------------------------------------- WiFi

void connectWiFi() {
  Serial.printf("[wifi] connecting to %s", WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);          // 关键：省电模式会让推流明显卡顿
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  uint32_t start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < WIFI_TIMEOUT_MS) {
    delay(200);
    Serial.print('.');
  }
  if (WiFi.status() != WL_CONNECTED) {
    Serial.println("\n[wifi] failed, restarting in 3s");
    delay(3000);
    ESP.restart();
  }
  Serial.printf("\n[wifi] ok, ip=%s\n", WiFi.localIP().toString().c_str());
}

// ---------------------------------------------------------------- 主流程

void setup() {
  Serial.begin(115200);
  delay(300);
  Serial.println();
  Serial.println("timelapse-cam booting");

  connectWiFi();
  if (!cameraInit()) {
    Serial.println("[cam] giving up, restarting in 3s");
    delay(3000);
    ESP.restart();
  }

  if (SERVER_TLS) {
    // 板子没有内置 CA 证书，只能跳过校验（setInsecure），靠域名本身区分服务器
    webSocket.beginSSL(SERVER_HOST, SERVER_PORT, SERVER_PATH);
    webSocket.setInsecure();
  } else {
    webSocket.begin(SERVER_HOST, SERVER_PORT, SERVER_PATH);
  }
  webSocket.onEvent(onWebSocketEvent);
  webSocket.setReconnectInterval(RECONNECT_MS);
  webSocket.enableHeartbeat(15000, 5000, 2);
  Serial.printf("[ws] connecting to %s://%s:%u%s\n", SERVER_TLS ? "wss" : "ws", SERVER_HOST, (unsigned)SERVER_PORT, SERVER_PATH);
}

void loop() {
  // 处理收发、心跳、重连，必须频繁调用；所以下面全部是非阻塞调度，不能用 delay(秒)
  webSocket.loop();

  // WiFi 掉线看门狗
  if (WiFi.status() != WL_CONNECTED) {
    if (wifiDownSince == 0) {
      wifiDownSince = millis();
    } else if (millis() - wifiDownSince > WIFI_DOWN_RESTART_MS) {
      Serial.println("[wifi] down too long, restarting");
      ESP.restart();
    }
  } else {
    wifiDownSince = 0;
  }

  const uint32_t now = millis();
  if (wsConnected && deviceMode == MODE_PREVIEW) {
    if (now - lastFrameMs >= PREVIEW_INTERVAL_MS) {
      lastFrameMs = now;
      sendFrame(FRAME_PREVIEW);
    }
  } else if (wsConnected && deviceMode == MODE_CAPTURE) {
    if (now - lastCaptureMs >= captureIntervalMs) {
      lastCaptureMs = now;
      sendFrame(FRAME_CAPTURE);
    }
  }

  delay(2);   // 让出一点时间给底层任务
}
