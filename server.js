// server.js — BẢN RÚT GỌN PHỤC VỤ WEBHOOK GET + SOCKET (user-room)

import express from "express";
import http from "http";
import { Server } from "socket.io";
import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";
import db from "./database.js";
import { sendTextMessage } from "./zalo_api.js";

dotenv.config();

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// --- Middleware
app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }));
app.use(express.static(path.join(__dirname, "public")));

// --- SOCKET.IO
io.on("connection", (socket) => {
  console.log("🟢 Client connected");

  // Room theo OA (giữ cho UI cũ)
  socket.on("join_oa_room", (oa_id) => {
    if (!oa_id) return;
    socket.join(`oa_${oa_id}`);
    console.log(`👤 join OA room: oa_${oa_id}`);
  });

  socket.on("leave_oa_room", (oa_id) => {
    if (!oa_id) return;
    socket.leave(`oa_${oa_id}`);
    console.log(`👋 leave OA room: oa_${oa_id}`);
  });

  // NEW: Room theo user_id_by_app (yêu cầu đề bài)
  socket.on("join_user_room", (userIdByApp) => {
    if (!userIdByApp) return;
    socket.join(`user_${userIdByApp}`);
    console.log(`👤 join USER room: user_${userIdByApp}`);
  });

  socket.on("leave_user_room", (userIdByApp) => {
    if (!userIdByApp) return;
    socket.leave(`user_${userIdByApp}`);
    console.log(`👋 leave USER room: user_${userIdByApp}`);
  });

  socket.on("disconnect", () => {
    console.log("🔴 Client disconnected");
  });
});

// --- WEB PAGES (đủ để test UI chat)
app.get("/dashboard", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "dashboard.html"));
});
app.get("/chat/:oaId", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "chat.html"));
});

// --- API BACKEND CHO FE (giữ nguyên contract FE của bạn)
// 1) Danh sách hội thoại
app.get("/api/conversations/:oa_id", async (req, res) => {
  const { oa_id } = req.params;
  try {
    const q = `
      SELECT DISTINCT ON (payload->'sender'->>'id')
        payload->'sender'->>'id' as user_id,
        COALESCE(payload->'sender'->>'displayName', payload->'sender'->>'display_name') as display_name,
        payload->'message'->>'text' as last_message,
        received_at,
        event_type
      FROM webhook_events
      WHERE oa_id = $1 AND event_type LIKE 'user_send_%'
      ORDER BY payload->'sender'->>'id', received_at DESC;
    `;
    const r = await db.query(q, [oa_id]);
    res.json(r.rows);
  } catch (e) {
    console.error("get conversations error:", e);
    res.status(500).json([]);
  }
});

// 2) Lịch sử tin nhắn
app.get("/api/messages/:oa_id/:user_id", async (req, res) => {
  const { oa_id, user_id } = req.params;
  try {
    const q = `
      SELECT * FROM webhook_events
      WHERE oa_id = $1 
        AND (
          (event_type LIKE 'user_send_%' AND payload->'sender'->>'id' = $2)
          OR
          (event_type LIKE 'oa_send_%' AND payload->'recipient'->>'id' = $2)
        )
      ORDER BY received_at ASC;
    `;
    const r = await db.query(q, [oa_id, user_id]);
    res.json(r.rows);
  } catch (e) {
    console.error("get messages error:", e);
    res.status(500).json([]);
  }
});

// 3) Gửi tin nhắn (giữ nguyên để bạn test gửi từ UI)
app.post("/api/send-message", async (req, res) => {
  try {
    const { oa_id, user_id, text } = req.body || {};
    if (!oa_id || !user_id || !text) {
      return res.status(400).json({ success: false, message: "Thiếu thông tin." });
    }
    const ok = await sendTextMessage(oa_id, user_id, text);
    if (ok) return res.json({ success: true, message: "Gửi tin nhắn thành công." });
    return res.status(500).json({ success: false, message: "Gửi tin nhắn thất bại." });
  } catch (e) {
    console.error("send-message error:", e);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// --- ✅ WEBHOOK GET THEO YÊU CẦU: /api/zalo/webhook (method: GET)
app.get("/api/zalo/webhook", async (req, res) => {
  try {
    // 1) Nhận payload JSON (ưu tiên ?data=<JSON string>)
    let payload = {};
    if (req.query.data) {
      payload = JSON.parse(req.query.data);
    } else if (Object.keys(req.query || {}).length) {
      payload = req.query; // fallback: gửi rời rạc
    } else if (req.rawBody?.length) {
      try { payload = JSON.parse(req.rawBody.toString("utf8")); } catch {}
    }

    // 2) Chuẩn hoá về format thống nhất
    const {
      app_id,
      sender,
      user_id_by_app,
      recipient,
      event_name,
      message,
      timestamp
    } = payload;

    const oa_id = recipient?.id || payload.oa_id || app_id;
    const normalized = {
      app_id: app_id || oa_id,
      oa_id,
      sender: sender || { id: user_id_by_app },
      user_id_by_app: user_id_by_app || sender?.id,
      recipient: recipient || { id: oa_id },
      event_name: event_name || "user_send_text",
      message: message || {},
      timestamp: timestamp || Date.now()
    };

    // 3) Lưu DB để phục vụ Conversations/History
    await db.query(
      `INSERT INTO webhook_events (oa_id, event_type, payload) VALUES ($1, $2, $3);`,
      [normalized.oa_id, normalized.event_name, normalized]
    );

    // 4) Emit socket:
    //    - room USER (đúng yêu cầu): user_<user_id_by_app>
    if (normalized.user_id_by_app) {
      io.to(`user_${normalized.user_id_by_app}`).emit("zalo_event", normalized);
    }
    //    - room OA (để UI cũ vẫn cập nhật)
    if (normalized.oa_id) {
      io.to(`oa_${normalized.oa_id}`).emit("zalo_event", normalized);
    }

    return res.status(200).json({
      status: "ok",
      routed_to_user_room: normalized.user_id_by_app || null,
      oa_room: normalized.oa_id || null
    });
  } catch (err) {
    console.error("GET /api/zalo/webhook error:", err);
    return res.status(500).json({ status: "error" });
  }
});

// --- START
const PORT = process.env.PORT || 3000;
const HOST = process.env.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1";
server.listen(PORT, HOST, () => {
  console.log(`🚀 Server listening at http://${HOST}:${PORT}`);
});
