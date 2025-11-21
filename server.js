// server.js —— MiniMax TTS 代理（全球线路默认 https://api.minimax.io）
// 环境变量：
//   MINIMAX_API_KEY    必填（minimax.io 控制台）
//   MINIMAX_API_BASE   选填，默认 https://api.minimax.io
//   DEBUG=1            选填，打开详细日志
//   TTS_MOCK=1         选填，返回本地静音 mp3 以便无额度时联调

const express = require("express");
const app = express();

const DEBUG = process.env.DEBUG === "1";
const API_BASE = process.env.MINIMAX_API_BASE || "https://api.minimax.io";
const T2A_URL = `${API_BASE}/v1/t2a_v2`;

app.use(express.json({ limit: "1mb" }));

// 轻量 CORS（如果只给 iOS 扩展/原生用，不需要；要给网页用就留着）
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS, GET");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.get("/health", (_req, res) => {
  res.json({ ok: true, api_base: API_BASE, t2a_url: T2A_URL });
});

app.post("/tts", async (req, res) => {
  const {
    text,
    voice_id = "female-yujie",
    format = "mp3",      // mp3 / wav / flac
    sample_rate = 32000,
    speed = 1.0,
    vol = 1.0,
    pitch = 0
  } = req.body || {};

  if (!text || !String(text).trim()) {
    return res.status(400).json({ error: "text required" });
  }
  if (!process.env.MINIMAX_API_KEY) {
    return res.status(500).json({ error: "server missing MINIMAX_API_KEY" });
  }

  // 本地 mock：无额度也能联调
  if (process.env.TTS_MOCK === "1") {
    // 约 0.5 秒静音 mp3（超小体积）
    const base64 = "SUQzAwAAAAAAQ1JFQVRPUgAA..."; // 这里用你自己的完整字符串
    const buf = Buffer.from(base64, "base64");
    res.set("Content-Type", "audio/mpeg");
    return res.end(buf);
  }

  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 30000);

    const upstream = await fetch(T2A_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.MINIMAX_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: "speech-02-turbo",
        text,
        stream: false,
        language_boost: "auto",
        output_format: "url", // 返回 url 或 hex
        voice_setting: { voice_id, speed, vol, pitch },
        audio_setting: { sample_rate, bitrate: 128000, format, channel: 1 }
      }),
      signal: ctrl.signal
    });
    clearTimeout(timer);

    const payloadText = await upstream.text();
    if (DEBUG) console.log("[minimax] status:", upstream.status, upstream.statusText);

    let parsed;
    try {
      parsed = JSON.parse(payloadText);
    } catch {
      parsed = undefined;
    }

    // 非 2xx：尽量把业务错误转为清晰的 HTTP
    if (!upstream.ok) {
      const base = parsed && parsed.base_resp;
      if (base && typeof base.status_code !== "undefined") {
        // 常见：1008 余额不足 → 402；其他给 400
        const httpCode = base.status_code === 1008 ? 402 : 400;
        if (DEBUG) console.error("[minimax] base_resp:", base);
        return res.status(httpCode).json({
          error: "upstream_error",
          code: base.status_code,
          message: base.status_msg
        });
      }
      // 无结构化信息：透明转发原文
      return res.status(upstream.status).send(payloadText);
    }

    // 成功：读取 data.audio（可能是 URL 或 HEX）
    const audioField = parsed?.data?.audio;
    if (!audioField) {
      if (DEBUG) console.error("[minimax] no audio in payload:", payloadText.slice(0, 200));
      return res.status(502).json({ error: "no audio in response" });
    }

    // URL：二次拉取并回传
    if (typeof audioField === "string" && audioField.startsWith("http")) {
      const a = await fetch(audioField);
      if (!a.ok) {
        const txt = await a.text();
        return res
          .status(502)
          .send(`fetch audio url failed: ${txt}`);
      }
      const ct =
        a.headers.get("content-type") ||
        `audio/${format === "wav" ? "wav" : format === "flac" ? "flac" : "mpeg"}`;
      const ab = await a.arrayBuffer();
      res.set("Content-Type", ct);
      res.set("Cache-Control", "no-store");
      return res.end(Buffer.from(ab));
    }

    // HEX：转二进制回传
    const buf = Buffer.from(String(audioField), "hex");
    const ct = `audio/${format === "wav" ? "wav" : format === "flac" ? "flac" : "mpeg"}`;
    res.set("Content-Type", ct);
    res.set("Cache-Control", "no-store");
    return res.end(buf);
  } catch (e) {
    const isAbort = e.name === "AbortError";
    if (DEBUG) console.error("proxy error:", e.name, e.message);
    return res
      .status(isAbort ? 504 : 502)
      .send(isAbort ? "upstream timeout" : "upstream error");
  }
});

// 启动 & 优雅退出
const server = app.listen(3000, () => {
  console.log("proxy on http://localhost:3000");
});

const shutdown = () => {
  server.close(() => process.exit(0));
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
