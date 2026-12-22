# รายงานการทดสอบ / Testing Report

Stage 1 + 1.1 — Foundation & Validation ทดสอบบน Node.js v24.22.1
ทุกเทสต์ใช้ mock ไม่มีการเรียกบริการจริงและไม่ใช้เครดิตจริง

## ผลจริง

| การทดสอบ | วิธี | ผล |
|---|---|---|
| Unit tests เดิม | `node --test` ก่อนแก้ | ผ่าน 8/8 |
| Syntax check | `npm run check` (`node --check` ทุกไฟล์ src/channels/test) | ผ่าน |
| Unit tests รวม | `npm test` | ผ่าน 17/17 |
| Web UI เสิร์ฟจริง | คัดลอกเฉพาะไฟล์เว็บไปโฟลเดอร์ชั่วคราว เสิร์ฟด้วย Python HTTP บน 127.0.0.1 แล้ว curl ทุก asset | 200 ทุกไฟล์ (index, app.js, agent.js, skill.json ทั้งสอง, manifest) |
| Web UI desktop/mobile | DOM double รัน event handler จริงในเทสต์ + ตรวจ viewport meta, media query 640px, โทนสว่างพาสเทลม่วงแบบ static | ผ่านตามขอบเขตนี้ ยังไม่ได้เปิดเบราว์เซอร์จริง |
| Streaming / tool calling | mock SSE: ประกอบอาร์กิวเมนต์ที่แตกเป็นชิ้น, สตรีมขาดถูกปฏิเสธ, tool loop หลายครั้งคง ID | ผ่าน |
| Error handling | mock HTTP 401/402/403/429/500 แปลงเป็นข้อความไทยพร้อมขั้นตอนต่อไป, SSE เสียรูปให้ error ไทย | ผ่าน |
| Timeout / cancellation | mock fetch ค้าง: timeout 10ms ให้ error "ตอบช้าเกินกำหนด", ผู้ใช้กดหยุดได้ AbortError แยกกัน | ผ่าน |
| แยก API Key / permission | เทสต์เว็บเดิม: คีย์ gateway กับ MCP token แยกปลายทาง, ไม่หลุดใน body, MCP token ไม่เก็บลง localStorage, ปฏิเสธอนุมัติแล้วเครื่องมือไม่ถูกเรียก | ผ่าน |
| Telegram | mock: เฉพาะเจ้าของแชทส่วนตัว, offset, /reset, นาฬิกา, config ผิดถูกปฏิเสธ | ผ่าน |
| Docker build/container | เครื่องทดสอบนี้ไม่มี Docker จึง build ในเครื่องนี้ไม่ได้ แต่ GitHub Actions CI build image และ smoke test (รันโดยไม่มี config ต้อง fail พร้อมข้อความบอกตัวแปรที่ขาด) | ผ่านใน CI (workflow runs บน branch นี้สำเร็จ) ยังไม่ได้รันด้วย config จริง |
| Telegram entry โดยไม่มี config | `node channels/telegram.js` | ออกด้วย error บอกตัวแปรที่ต้องตั้ง ตามที่คาด |
| MCP approval target (Stage 1.1) | เซิร์ฟเวอร์ `demo` และ `demo_` พร้อมกัน ตรวจ descriptor และปลายทางที่เรียกจริง | ผ่าน แสดงและเรียก `demo-underscore.invalid` ถูกต้อง ปิดหลังยืนยันแล้วไม่เรียก |
| Docker smoke checker | exit 0/1 × ข้อความถูก/ผิด 4 กรณี | ผ่านเฉพาะ exit ไม่ใช่ศูนย์และข้อความบอกตัวแปร |
| Static web server | allowlist + HTTP จริงไฟล์ `.env`/`.git`/tests/channels/package.json | ไฟล์เว็บ 200 ไฟล์ภายใน 404 ทุกจุด |
| เบราว์เซอร์จริง Chromium | CDP, viewport 1280 และ 360px, mock Gateway/MCP, ปฏิเสธ/อนุมัติ, สตรีมค้างแล้วกดหยุด, reload | ผ่านทั้งสองขนาด ไม่มี overflow แนวนอน คีย์คงอยู่หลัง reload |

## ข้อจำกัด

- ไม่มี credentials จริง จึงไม่ได้ทดสอบ gateway จริง, MCP server จริง,
  Telegram จริง และไม่ได้วัดว่าโมเดลแต่ละตัวรองรับ tool calling จริงแค่ไหน
- เบราว์เซอร์จริงตรวจด้วย Chromium headless ผ่าน CDP และ mock เท่านั้น ยังไม่ใช่ Safari/อุปกรณ์จริง
- Docker ยืนยัน build/container ได้จาก CI แล้ว แต่ยังไม่ได้รันด้วย config จริงบน VPS

## Stage 2.1

| การทดสอบ | ผล |
|---|---|
| ชุดเทสต์ร่วม in-memory + SQLite: แยกเจ้าของ A/B, ปฏิเสธฟิลด์ลับ, transaction rollback, ลบไม่กระทบเจ้าของอื่น | ผ่านทั้งสอง adapter |
| Migration ข้อมูลเก่าไม่มี `updatedAt` | ผ่าน ข้อมูลเดิมอยู่ครบ รันซ้ำไม่พัง |
| SQLite ปิดแล้วเปิดไฟล์เดิม (จำลอง restart) | ผ่าน ข้อมูลยังอยู่ |
| IndexedDB | โค้ดพร้อม ใช้จริงใน Stage 2.2/2.3 ผ่านเบราว์เซอร์ Chromium |

## Stage 2.2

| การทดสอบ | ผล |
|---|---|
| SessionManager: สร้าง/ต่อเทิร์น/กันซ้ำ/เปลี่ยนชื่อ/ค้นหา/ลบ/แยก owner+channel/กู้หลัง restart | ผ่าน |
| Telegram persistence: restart แล้วประวัติกลับมา, replay update เดิมไม่ซ้ำ, offset ถูกบันทึก | ผ่าน |
| เว็บเดิมทั้งหมด (ประวัติถาวรปิดเป็นค่าเริ่มต้น) | ผ่าน ไม่เปลี่ยนพฤติกรรมเดิม |

## Stage 2.3 + Acceptance

| การทดสอบ | ผล |
|---|---|
| MemoryManager: confirm gate, CRUD, toggle, scope, relevance, แยก owner, migration, ปฏิเสธฟิลด์ลับ | ผ่าน |
| Acceptance เบราว์เซอร์ Chromium จริง + IndexedDB จริง + mock Gateway: "จำไว้ว่าฉันชื่อไซเดียร์ และใช้เวลาไทยในการทำรายงาน" → ยืนยัน → reload → ห้องใหม่ → ถามชื่อ/เขตเวลา | ผ่าน ตอบถูกจากบริบทความจำ |
| ลบความจำ → ห้องใหม่ → ถามซ้ำ | ผ่าน ตอบไม่ทราบ และ system prompt ไม่มีข้อมูลที่ลบแล้ว |
| เทสต์รวมทั้งหมด | ดูผล `npm test` ล่าสุดในรายงาน handoff |

## Stage 2.4

| การทดสอบ | ผล |
|---|---|
| P1-01 rollback ของ A ไม่ลบ commit ของ B (memory + SQLite) อ่านระหว่าง tx ไม่เห็นข้อมูลค้าง | ผ่านทั้งสอง adapter |
| P1-01 concurrent transaction หลาย owner ผสม commit/rollback | ผ่านทั้งสอง adapter |
| Backend ไม่มี transaction จริง | ถูกปฏิเสธ ไม่จำลอง atomicity |
| P2-01 append พร้อมกัน 100 turn seq ไม่ซ้ำ turnCount ตรง duplicate พร้อมกัน idempotent ลบห้องไม่มี orphan | ผ่าน |
| P1-02 volatile flag, migration retry ไม่ซ้ำ, partial failure rollback, quota error ไทย | ผ่าน |
| P1-03 preview ตรง request body, legacy แสดงและแนบจริง, scope แยก, ไม่ซ้ำหลังย้าย | ผ่าน unit + เบราว์เซอร์จริง |
| P2-02 offset 42 โหลดก่อน poll แรก, replay/reset dedupe, send failure ไม่ retry, context cap หลัง restart | ผ่าน mock Telegram |
| เบราว์เซอร์จริง Chromium: เดิม 2 ชุด + multi-tab IndexedDB append 40 turn สองแท็บ seq ไม่ซ้ำ | ผ่าน 3/3 (opt-in `SYDEAR_BROWSER_TEST=1`) |
| เทสต์รวมรอบแรก | `npm test` ผ่าน 44, ข้าม browser opt-in (ไม่นับเป็นผ่าน) |

## Stage 2.4 Review Fixes

| การทดสอบ | ผล |
|---|---|
| P1-05 DB พลาดตอนโหลด session/history/offset: ไม่ poll, retry โหลด offset 42 + ประวัติครบ ไม่ซ้ำ | ผ่าน mock Telegram + failure injection (ก่อนแก้พัง 6/6) |
| P1-05 concurrent poll ใช้ initialization เดียว, บันทึกประวัติพลาดไม่ส่ง/ไม่ done/offset ไม่เลื่อน, เขียน offset พลาด RAM ไม่เลื่อน | ผ่าน |
| P1-04 แท็บ B แก้/ลบความจำเดิมระหว่าง migration, สองแท็บย้ายพร้อมกัน, พลาดแล้ว retry, reload กลางทาง, ไม่เขียนทับที่ผู้ใช้แก้ | ผ่าน (ต้นฉบับไม่หาย ไม่มีข้อมูลซ้ำ) |
| P2-03 revision เปลี่ยนเมื่อ add/edit/delete/disable/scope/legacy, พิมพ์ query ใหม่สถานะเดิมไม่ต้องยืนยัน | ผ่าน |
| เบราว์เซอร์จริงสองแท็บ: B เพิ่มความจำ preview A sync เอง, ความจำที่ A ยังไม่เห็นต้องยืนยันก่อนส่ง (ปฏิเสธ = ไม่ส่ง), migration ข้ามแท็บ | ผ่าน Chromium จริง 4/4 ชุด browser |
| เทสต์รวม | `npm test` ผ่าน 58, ข้าม browser opt-in 4 (ไม่นับเป็นผ่าน), `npm run check` ผ่าน |

## Stage 2.4 Final Review Fixes

| การทดสอบ | ผล |
|---|---|
| P1-06 ลบ/แก้ต้นฉบับระหว่าง migration, crash ก่อน finalize, ต้นฉบับหายหลัง crash, concurrent ไม่มี Web Locks, ไม่เขียนทับที่ผู้ใช้แก้ | ผ่าน ตรวจ gateway request body จริงผ่าน mock context (ก่อนแก้พัง 4/6) |
| P1-07 background preview update ไม่นับว่าตรวจแล้ว, explicit inspection ไม่ถามซ้ำ, ไม่เคยตรวจต้องยืนยัน, ว่างไม่ถาม | ผ่าน unit + Chromium สองแท็บ (ปฏิเสธ = 0 request, คืนข้อความที่พิมพ์) |
| P1-08 ลบ/ปิด/แก้/เพิ่ม/เปลี่ยน scope ระหว่างกล่องยืนยัน, revision ต่อเนื่องหลายรอบ, เพดานวงวน, ยกเลิกระหว่าง revalidate, สถานะเดิมไม่ถาม | ผ่าน ตรวจ final outbound body ทุกกรณี |
| เบราว์เซอร์จริง Chromium | ผ่าน 4/4 ชุด browser (opt-in) รวม multi-tab |
| เทสต์รวม | `npm test` ผ่าน 75, ข้าม browser opt-in 4 (ไม่นับเป็นผ่าน), `npm run check` ผ่าน |

## Stage 2.4 Final Verification

| การทดสอบ | ผล |
|---|---|
| P1-06 finalize window: อีกแท็บสร้าง context/ส่งระหว่าง finalize + ลบต้นฉบับ | ผ่าน สำเนาไม่เข้า gateway body ก่อนตรวจเสร็จ (ก่อนแก้ส่งได้จริง) |
| P1-06 crash หลังลบต้นฉบับก่อน activation, journal recovery | ผ่าน finalize ครั้งเดียว ไม่หาย ไม่ซ้ำ pending ไม่เข้า context |
| P1-06 delete/edit intent รอ lock ระหว่าง migration | ผ่าน intent ชนะสำเนาที่ย้าย ชุดเก่าไม่ถูกส่ง |
| P1-07 query/scope เปลี่ยนเลือกความจำที่ยังไม่ตรวจ สถานะเดิม | ผ่าน ต้องยืนยันใหม่ (ก่อนแก้ไม่ถาม) |
| P1-08 hash collision จำลอง revision เท่ากันเนื้อหาต่างกัน | ผ่าน exact content comparison ไม่ approve ข้ามเนื้อหา |
| P1-08 เปลี่ยนหลัง revalidation ก่อน dispatch, ปฏิเสธ | ผ่าน dispatch เฉพาะเนื้อหาตรวจสุดท้าย ปฏิเสธ = 0 dispatch |
| เบราว์เซอร์จริง Chromium multi-tab | ผ่าน 4/4 (opt-in) |
| เทสต์รวม | `npm test` ผ่าน 84, ข้าม browser opt-in 4 (ไม่นับเป็นผ่าน), `npm run check` ผ่าน |

## Stage 3.1 MVP

ทุกเทสต์ใช้ mock ไม่เรียก SYDEAR Gateway จริง และไม่เรียก InstaBox จริง

| การทดสอบ | ผล |
|---|---|
| Provider adapter: stream, error auth/quota/429/5xx, redaction | ผ่าน |
| Custom base URL: HTTPS, ห้ามฝังคีย์, SSRF, redirect ไม่ส่งคีย์, ยืนยัน origin | ผ่าน |
| Timeout รวม: LLM 90 วิ, tool/compute 180 วิ, ทั้งเทิร์น 10 นาที, ขอบเขต env | ผ่าน |
| Compute `none`: สถานะไทย, not_configured, ไม่เสนอเครื่องมือ | ผ่าน |
| Compute `instabox` mock: `X-API-Key`, wake/exec/ไฟล์/screenshot/pause, คีย์ไม่รั่ว, path jail | ผ่าน |
| Compute approval: งานเปลี่ยนเครื่องขออนุมัติ, ปฏิเสธแล้วไม่เรียกเครื่อง | ผ่าน |
| เทสต์เดิม Stage 1–2.4 | ผ่านครบ ไม่ลดจำนวน |
| เทสต์รวม | `npm test` ผ่าน 91, ข้าม browser opt-in 4, `npm run check` ผ่าน |
