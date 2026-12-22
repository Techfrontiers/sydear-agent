# สถานะการพัฒนา / Implementation Status

อัปเดต: Stage 3.1 MVP — SYDEAR Gateway First, unified timeouts, ComputeProvider `none`/`instabox`

## สิ่งที่มีอยู่แล้วจาก v0.2 preview

| ส่วน | สถานะ | หมายเหตุ |
|---|---|---|
| Agent Core (`src/agent.js`) | ใช้งานได้ | วงจรเรียกเครื่องมือสูงสุด 8 รอบ / 8 ครั้ง ไม่บันทึกเทิร์นที่ถูกขัดจังหวะ |
| Tool Calling Loop | ใช้งานได้ | ต้องขออนุญาตก่อนเรียกเครื่องมือภายนอก ค่าเริ่มต้นปฏิเสธ |
| Gateway client (`src/gateway.js`) | ใช้งานได้ | SSE streaming, โมเดล 9 ตัว, ข้อความ error ภาษาไทย |
| MCP Client (`src/mcp.js`) | ใช้งานได้แบบจำกัด | Remote HTTPS เท่านั้น, protocol 2025-03-26, ไม่มี stdio/OAuth |
| Skills Manager (`src/skills.js`) | ใช้งานได้แบบจำกัด | สกิลติดเครื่อง 2 ตัว เปิด/ปิดได้ ยังไม่มี registry |
| Memory | ใช้งานได้แบบจำกัด | ข้อความที่ผู้ใช้เขียนเอง เก็บใน localStorage ไม่เข้ารหัส |
| Telegram Bot (`channels/telegram.js`) | ใช้งานได้แบบจำกัด | เจ้าของคนเดียว แชทส่วนตัว ประวัติใน RAM |
| Docker | มี Dockerfile | คอนเทนเนอร์รัน Telegram worker เป็น non-root |
| BYOC | แผนเท่านั้น | ดู `docs/BYOC.md` ยังไม่เปิดใช้งาน |

## สิ่งที่ Stage 1 เพิ่ม

- `package.json` (`type: module`, engines Node >= 22, scripts: `test`, `check`,
  `start:telegram`, `serve:web`) — เดิมไม่มีไฟล์นี้ โค้ด ESM พึ่งการเดาชนิดไฟล์ของ Node
- `.env.example` แบบไม่มีคีย์จริง และ `.gitignore` กัน `.env.*` ยกเว้นตัวอย่าง
- GitHub Actions CI: syntax check, unit tests (mock), Docker build, Docker smoke
- Timeout ฝั่ง gateway (ค่าเริ่มต้น 180 วินาที) แยกจากปุ่มหยุดของผู้ใช้
- ตรวจรูปข้อมูล MCP tools / skill definitions ก่อนใช้งาน
- เทสต์เพิ่ม 9 เคส รวมเป็น 17 เคส
- เอกสารสถานะ รายงานทดสอบ ปัญหาที่รู้ และ handoff

## สิ่งที่ยังไม่ทำ (รอ Master Plan)

- ฟีเจอร์ขนาดใหญ่ทุกชนิด, skill registry, MCP stdio/OAuth, persistent sessions
- ล็อกอินบัญชี SYDEAR / โทเคนชั่วคราวแทนการวางคีย์เอง
- BYOC, permission policies, scheduled jobs, native packaging
- ไม่ merge เข้า `main` และไม่ deploy production ใน Stage นี้

## Stage 2.1 — Storage Layer (branch `stage-2/storage-layer`)

- อินเทอร์เฟซกลาง `src/storage.js`: `init/put/get/list/delete/transaction/close`
  ทุกเรคคอร์ดผูก `owner` ไม่มีทางอ่านข้ามเจ้าของ ปฏิเสธฟิลด์ลับ
  (`apiKey`, `token`, `password`, `secret`, `authorization`) ไม่ให้ลงที่เก็บ
- Adapter: in-memory (เทสต์), IndexedDB (`src/storage-indexeddb.js`, เบราว์เซอร์),
  SQLite (`src/storage-sqlite.js`, self-host, `node:sqlite`, WAL, transaction จริง)
- Schema รุ่น 2: คอลเลกชัน `sessions`, `turns`, `memories`, `meta`
  SQLite ตารางเดียว `records(collection, owner, id, data JSON, updated_at)`
  primary key `(collection, owner, id)`; IndexedDB object store ต่อคอลเลกชัน
  key `owner\0id` + index `owner`
- Migration: รุ่น 0/1 → 2 เติม `updatedAt` โดยไม่ทำข้อมูลเดิมหาย รันซ้ำได้
  ข้อมูลรุ่นใหม่กว่าโปรแกรมจะปฏิเสธแทนการเขียนทับ

## Stage 2.2 — Persistent Sessions (branch `stage-2/persistent-sessions`)

- `src/sessions.js` SessionManager บน storage layer: สร้าง/เปิด/เปลี่ยนชื่อ/ลบห้อง,
  ค้นหาจากชื่อและเนื้อหา, กู้ประวัติหลัง restart, แยก owner + channel
- บันทึกเฉพาะเทิร์นที่จบสมบูรณ์ (ยกเลิกกลางทางไม่สร้างประวัติเสีย)
  `appendTurn` กันซ้ำด้วย turnId (Telegram replay / retry ไม่บันทึกซ้ำ)
- เว็บ: สวิตช์ "บันทึกประวัติถาวร" ปิดเป็นค่าเริ่มต้น (opt-in) เปิดแล้วใช้ IndexedDB
  รายการห้อง เปิดห้องเดิม เปลี่ยนชื่อ ลบ ค้นหาได้ในตั้งค่า
- Telegram: opt-in ด้วย `SYDEAR_PERSIST_HISTORY=1` + `SYDEAR_DB_PATH` (SQLite)
  คงประวัติและ offset ข้าม restart, `/reset` ลบห้องเดิมจริง

## Stage 2.3 — Long-term Memory (branch `stage-2/long-term-memory`)

- `src/memory.js` MemoryManager: เพิ่ม/แก้ไข/ลบ/ค้นหา/เปิด-ปิดรายรายการ/scope
  บันทึกได้เฉพาะเมื่อผู้ใช้ยืนยัน (`confirmed`) ไม่มี autonomous memory writing
- Context injection เฉพาะความจำที่เปิดใช้และเกี่ยวข้องกับคำถาม
  หน้าเว็บแสดง "ความจำที่จะส่งให้โมเดล" ก่อนส่งทุกครั้ง
- แชทพูด "จำไว้ว่า ..." ระบบถามยืนยันก่อนบันทึกเสมอ ปฏิเสธแล้วไม่บันทึก
- ย้ายความจำเดิม (localStorage) เข้ารายการได้แบบยืนยันก่อน ลบต้นฉบับหลังย้ายสำเร็จ
- ความจำแยกตาม owner และ storage layer ปฏิเสธฟิลด์ลับ คีย์ไม่อยู่ในความจำ/log

## Stage 2.4 — Data Integrity & Reliability

- Transaction isolation: คิวเขียน FIFO + อ่านรอระหว่าง transaction
  SQLite `BEGIN IMMEDIATE`, IndexedDB transaction ครอบทุก collection
  rollback ไม่ลบงานที่ commit แล้วของผู้อื่นอีก
- Store รายงาน `persistent`/`kind` RAM fallback เตือนภาษาไทย
  migration ไม่ลบต้นฉบับเมื่อที่เก็บไม่ถาวร retry ไม่ซ้ำ ตรวจปลายทางก่อนลบ
- Context Builder กลาง (`src/context.js`) preview ตรง request จริง
  scope บังคับใช้จริง render กัน race
- `appendTurn`/ลบ/เปลี่ยนชื่อห้องเป็น transaction เดียว seq/turnCount
  ถูกต้องเมื่อเขียนพร้อมกันและหลายแท็บ
- Telegram โหลด offset ก่อน poll แรก claim/dedupe แยกจาก session
  offset เลื่อนหลังจัดการเสร็จ ไม่ retry side effect ที่ยืนยันผลไม่ได้
- Docker volume `/data` สำหรับ SQLite non-root
- รายละเอียด: `docs/storage-architecture.md`, `docs/data-integrity.md`

## Stage 3.1 — MVP

- SYDEAR Gateway `https://sydear.space/v1` ยังเป็นค่าเริ่มต้น โมเดลเดิม 9 ตัว
- Provider adapter แบบ OpenAI-compatible รองรับ custom base URL แบบขั้นสูง พร้อมตรวจ URL/TLS/redirect
- Timeout รวมทั้งเว็บและ Telegram: LLM 90 วิ, tool/compute 180 วิ, ทั้งเทิร์น 10 นาที
- `ComputeProvider` ค่าเริ่มต้น `none`; `instabox` ใช้ `INSTABOX_API_KEY` รูปแบบ `ibk_...` และหัวข้อ `X-API-Key`
- เครื่องมือ compute โผล่เฉพาะเมื่อไม่ใช่ `none` และงานเปลี่ยนเครื่องต้องอนุมัติรายครั้ง
- คู่มือ: `docs/instabox-setup-th.md`
