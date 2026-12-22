# SYDEAR Agent — Architecture

## หลักคิด / Principles

1. **open bot** — โอเพนซอร์ส ติดตั้งเองได้ (self-host) ใครก็เอาไปรันบอทของตัวเองได้
2. **เว็บก่อน แอปทีหลัง** — โค้ดเว็บชุดเดียว ห่อเป็น PWA / Capacitor / Tauri ได้
3. **เกตเวย์เราเป็นค่าเริ่มต้น** — SYDEAR Gateway คือผู้ให้บริการโมเดลเริ่มต้น เครดิตเดียวจบ แต่โครงเปิดให้เปลี่ยนผู้ให้บริการได้
4. **เครื่องมือเป็นปลั๊กอิน** — สกิลและ MCP server เพิ่มความสามารถโดยไม่แก้แกน
5. **คีย์ของผู้ใช้อยู่กับผู้ใช้** — ช่วงแรกคีย์เก็บใน localStorage เท่านั้น
   ระยะต่อไปเปลี่ยนเป็นล็อกอินบัญชี SYDEAR แล้วออกโทเคนชั่วคราวให้แอป

## v0.2 preview

- src/agent.js exports runTurn. Web and Telegram inject chat, registry, approval and history. The default policy denies tool calls.
- Each turn permits up to eight model requests and eight tool executions. The last request is reserved for an answer. This is not a monetary cap. Interrupted turns are not committed to history. External effects can still persist.
- src/gateway.js assembles SSE deltas. src/tools.js rejects duplicate or invalid names. Only trusted bundled code can implement browser skills. The clock and Thai prompt can be disabled independently.
- src/app.js builds a registry per turn. Browser memory is explicit user text. Chat history is in RAM. Only key, preferences and memory persist across reloads. Previously shared results can remain in chat until reset.
- src/mcp.js supports remote HTTPS MCP 2025-03-26 tools over JSON or SSE, up to ten list pages. No stdio, OAuth or automatic reconnection. Treat tool descriptions and outputs as untrusted. Only connect trusted endpoints. Tool metadata reaches the gateway before execution approval.
- channels/telegram.js is a single-owner polling adapter. It never reads browser credentials. Only the bundled clock is available. A dedicated worker, durable job store and permissions are future work.

## Computer / BYOC (planned)

The optional [BYOC plan](docs/BYOC.md) connects an agent to compute paid for and controlled by its user. A user-run worker owns provider credentials, checks job permissions, and reconciles machine state independently of the browser. Model billing stays separate. The current Telegram container does not grant machine access.

## ห่อเป็นแอป / Wrapping as an app

| ขั้น | วิธี | ได้อะไร |
|---|---|---|
| 1 | PWA (`manifest.webmanifest` + service worker) | ติดตั้งบนมือถือ/คอมจากเบราว์เซอร์ ไม่ต้องผ่านสโตร์ |
| 2 | Capacitor | แอป Android/iOS ลงสโตร์ ใช้ปลั๊กอินเครื่อง (แจ้งเตือน ไฟล์) |
| 3 | Tauri | แอปเดสก์ท็อปเบา เปิดทาง MCP stdio และเครื่องมือในเครื่อง |

โค้ดเว็บชุดเดียวใช้ทั้งสามขั้น ไม่เขียนใหม่

## ความปลอดภัย / Security notes

- ไม่ฝังคีย์จริงในโค้ดหรือ repo เด็ดขาด
- เครื่องมือที่ทำลายข้อมูลต้องขอผู้ใช้ยืนยันก่อนรัน (ขั้น tool loop)
- MCP server ภายนอกถือว่าไม่น่าเชื่อถือ: แสดงชื่อเครื่องมือและอาร์กิวเมนต์ก่อนรัน
- เพดานรอบเครื่องมือต่อข้อความ กันเผาเครดิตเงียบๆ
