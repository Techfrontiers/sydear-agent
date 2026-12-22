# SYDEAR Agent

บอทเอเจนต์ส่วนตัวแบบโอเพนซอร์ส (open bot) — ติดตั้งเองได้ คุยสั่งงานได้
ติดตั้งสกิลเพิ่มได้ ต่อเครื่องมือผ่าน MCP ได้ และต่อช่องทางแชทต่างๆ ได้ในระยะต่อไป
ใช้ SYDEAR Gateway เป็นผู้ให้บริการโมเดลเริ่มต้น เครดิตเดียวจบ ไม่ต้องถือคีย์หลายเจ้า

An open-source personal agent bot — self-hostable, with installable skills,
MCP tool support, and chat channels on the roadmap. SYDEAR Gateway is the
default model provider: one account, one credit balance.

## สถานะ / Status

เวอร์ชันแรก (v0.1 scaffold): แชทสตรีมมิงใช้งานได้จริงผ่าน SYDEAR Gateway
โครงสกิลและ MCP วางไว้แล้ว รอต่อสายในรอบถัดไป

v0.1 scaffold: working streaming chat via the SYDEAR Gateway (OpenAI-compatible),
with the skills + MCP architecture laid out for the next iterations.

## วิธีใช้ / Usage

1. เปิด `index.html` ในเบราว์เซอร์ (หรือเสิร์ฟโฟลเดอร์นี้ด้วย static server)
2. ใส่ SYDEAR Gateway API key ของตัวเองในช่องตั้งค่า
   (คีย์เก็บใน `localStorage` ของเบราว์เซอร์เครื่องนั้นเท่านั้น ไม่ส่งไปไหนนอกจากเกตเวย์)
3. เลือกโมเดล แล้วเริ่มคุยได้เลย

1. Open `index.html` (or serve this folder statically).
2. Paste your own SYDEAR Gateway API key in Settings.
   The key stays in your browser `localStorage` and is only sent to the gateway.
3. Pick a model and chat.

repo เปิดสาธารณะแบบโอเพนซอร์ส แต่ยังไม่เปิดเว็บให้ใช้ทั่วไป / Public open-source repo; hosted version not launched yet.

## โมเดล / Models

โมเดลทั้งหมดมาจาก SYDEAR Gateway: glm-5.3-flash (ค่าเริ่มต้น), glm-5.2,
qwen4-35b-a3b, qwen3.5-397b, deepseek-v4.1-flash-1017, gemma-4-31b-it,
gemma-4-26b-a4b-it, nemotron-SEA-LION-v4.8-120b-a12b,
qwen-SEA-LION-v5-397b-a17b-plus

## แผน / Roadmap

- [x] เว็บแชทสตรีมมิง โทนสว่างพาสเทล (v0.1)
- [ ] วงจรเอเจนต์เรียกเครื่องมือ (tool calling loop) เต็มรูปแบบ
- [ ] MCP client: เชื่อม MCP server ระยะไกล (Streamable HTTP) เพิ่มเครื่องมือให้เอเจนต์
- [ ] ระบบสกิล: ติดตั้ง/เปิด-ปิดสกิลจากโฟลเดอร์ `skills/` และทะเบียนสกิล
- [ ] ช่องทางแชท (channels): Telegram ก่อน แล้วค่อยขยายไปช่องทางอื่น
- [ ] โหมดติดตั้งเอง (self-host): รันบอทบนเครื่อง/เซิร์ฟเวอร์ของตัวเอง
- [ ] ล็อกอินบัญชี SYDEAR โดยตรง ไม่ต้องวางคีย์เอง หักเครดิตจากบัญชี
- [ ] ห่อเป็นแอป: PWA ก่อน (ติดตั้งบนมือถือได้ทันที) แล้วค่อยพิจารณา
      Capacitor (มือถือ) / Tauri (เดสก์ท็อป) จากโค้ดเว็บชุดเดียวกัน

- [x] Streaming web chat, light pastel UI (v0.1)
- [ ] Full tool-calling agent loop
- [ ] MCP client for remote MCP servers (Streamable HTTP)
- [ ] Skills system: install/enable skills from `skills/` + a registry
- [ ] Chat channels: Telegram first, more later
- [ ] Self-host mode: run the bot on your own machine/server
- [ ] SYDEAR account sign-in (no manual key), credits deducted from account
- [ ] Wrap as app: PWA first, then Capacitor (mobile) / Tauri (desktop)
      from the same web codebase

## โครงสร้าง / Layout

```
index.html          หน้าเว็บหลัก
src/app.js          UI + วงจรแชทสตรีมมิง
src/gateway.js      ตัวเรียก SYDEAR Gateway (OpenAI-compatible, SSE)
src/tools.js        ทะเบียนเครื่องมือของเอเจนต์
src/mcp.js          MCP client (JSON-RPC over Streamable HTTP)
src/skills.js       ตัวโหลดสกิล
skills/             สกิลตัวอย่าง
ARCHITECTURE.md     การออกแบบสกิล + MCP + แผนห่อแอป
manifest.webmanifest  PWA manifest (ขั้นแรกของการห่อแอป)
```

ดูรายละเอียดการออกแบบที่ [ARCHITECTURE.md](ARCHITECTURE.md)
