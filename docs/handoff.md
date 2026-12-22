# Handoff — Stage 1 Foundation & Validation

จาก: มีนา (Lead Developer) ถึง: มังคุด (System Architect & Code Reviewer)

## สรุป

ตรวจโค้ด v0.2 preview ทั้งหมดบน branch `feature/agent-v02` แล้วทำ Stage 1
บน branch `stage-1/foundation-validation` โดยไม่เปลี่ยนสถาปัตยกรรมหลัก
ไม่ merge `main` ไม่ deploy production และไม่ใช้เครดิตจริง

## สิ่งที่เปลี่ยน

- เพิ่ม `package.json`, `.env.example`, GitHub Actions CI
- ปรับ Dockerfile ให้คัดลอก `package.json` และตั้ง `NODE_ENV=production`
- แก้บั๊กขอบเขต 10 จุด (ดู `docs/known-issues.md` ส่วน "แก้แล้ว")
- เพิ่มเทสต์ `test/foundation.test.js` 9 เคส รวม 17 เคส
- เอกสาร: implementation-status, testing-report, known-issues, handoff
- README ชี้ไป `.env.example` และวิธีทดสอบใหม่

## ผลทดสอบจริง

- `npm run check` ผ่าน, `npm test` ผ่าน 17/17 (mock ทั้งหมด)
- เสิร์ฟไฟล์เว็บจริงบนเครื่องแล้ว curl ได้ 200 ทุก asset
- Docker build ในเครื่องนี้ทำไม่ได้ (ไม่มี Docker) แต่ CI build + smoke ผ่านแล้ว
- ยังไม่ได้ทดสอบบริการจริงและเบราว์เซอร์จริง รายละเอียดใน testing-report

## Stage 1.1 (แก้ตามรีวิว PR #2)

- [P1] MCP approval ผูก descriptor กับ Tool Registry ไม่เดาปลายทางจากชื่อ
  ทดสอบ `demo`/`demo_` และปิดเซิร์ฟเวอร์หลังยืนยันแล้ว
- [P2] Docker smoke ตรวจ exit code และข้อความผ่านสคริปต์แยก มีเทสต์ผ่าน/ไม่ผ่าน
- [P2] `serve:web` เป็น allowlist static server ไฟล์ภายในได้ 404
- เบราว์เซอร์จริง Chromium 1280/360px ด้วย mock Gateway/MCP ผ่าน
  (อนุมัติ ปฏิเสธ สตรีมค้าง กดหยุด reload) timeout คงเดิม 180 วินาที

## ขอให้มังคุดตัดสิน

1. เลือก LICENSE สำหรับโอเพนซอร์ส (ตอนนี้ไม่มีไฟล์)
2. Timeout gateway 180 วินาทีเหมาะกับงานยาวหรือไม่ หรือควรเป็น idle timeout
3. ลำดับ Master Plan: persistent sessions, skill registry, MCP stdio
   หรือล็อกอินบัญชี SYDEAR ก่อน
4. เกณฑ์ยืนยัน tool calling รายโมเดลกับ gateway จริงโดยไม่เผาเครดิตเกินจำเป็น

## Stage 1.1 → Stage 2 (รายงานส่งมังคุด)

- Stage 1.1 ปิด P1 MCP approval target, P2 Docker smoke, P2 static allowlist
  และทดสอบเบราว์เซอร์จริง 1280/360px ด้วย mock (PR #2)
- Stage 2.1 Storage Layer: interface กลาง, in-memory/IndexedDB/SQLite,
  migration รุ่น 2, แยก owner, ปฏิเสธฟิลด์ลับ (PR #3)
- Stage 2.2 Persistent Sessions: ห้องสนทนา opt-in, กันเทิร์นซ้ำ,
  Telegram persistence + offset ข้าม restart (PR #4)
- Stage 2.3 Long-term Memory: ยืนยันก่อนบันทึกเท่านั้น, relevance injection,
  แสดงความจำที่จะส่ง, migration ความจำเดิม (PR #5)
- Acceptance ผ่านใน Chromium + IndexedDB จริง (mock Gateway):
  จำชื่อ/เวลาไทย → reload → ห้องใหม่ → ตอบถูก; ลบแล้วไม่แนบอีก
- ไม่ merge main, ไม่ deploy production, ไม่ใช้เครดิตจริง, ไม่เลือก LICENSE
- ข้อเสนอ Stage 3 ตาม Master Plan v0.4: ตารางทดสอบโมเดล 9 ตัว
  (แชท/สตรีม/เครื่องมือ), permission + budget policy, BYOK provider selection

## Stage 2.4 — Data Integrity & Reliability (รายงานส่งมังคุด)

แก้ครบ 5 จุดจากรีวิว PR #3–#5 พร้อม regression test ทุกจุด
รายละเอียด root cause/วิธีแก้/ผลทดสอบอยู่ใน PR description และ
`docs/storage-architecture.md` + `docs/data-integrity.md`
ไม่ merge main ไม่ deploy ไม่ใช้เครดิตจริง ไม่เลือก LICENSE ไม่เริ่ม Stage 3

## Stage 2.4 Review Fixes (รายงานส่งมังคุด Final Review)

- P1-04 Cross-tab migration: Web Locks + snapshot version check
  แท็บอื่นแก้ระหว่างย้ายจะไม่ถูกลบ conflict แจ้งภาษาไทย retry ไม่ซ้ำ
- P1-05 Telegram init: temp state, loaded หลังสำเร็จเท่านั้น,
  retry ได้, concurrent init เดียว, บันทึกประวัติก่อนส่งคำตอบ
- P2-03 Cross-tab preview: BroadcastChannel + storage event sync,
  state/sent revision, ยืนยันก่อนส่งความจำที่ยังไม่เห็น
- ผลทดสอบ: `npm test` ผ่าน 58 ข้าม browser opt-in 4,
  เบราว์เซอร์จริงสองแท็บผ่าน 4/4, CI/Docker ดูใน PR #6
- ไม่ merge main ไม่ deploy ไม่ใช้เครดิตจริง ไม่เลือก LICENSE ไม่เริ่ม Stage 3
- พร้อม Final Review ก่อนอนุมัติ Stage 3 (LICENSE ยังรอเจ้าของตัดสิน)

## Stage 2.4 Final Review Fixes (รายงานส่งมังคุด Final Review)

- P1-06 Pending migration journal: สำเนาที่ย้ายใช้ไม่ได้จนกว่า finalize
  ต้นฉบับเปลี่ยน/ถูกลบระหว่างทาง = ถอนสำเนาของ attempt นั้น
  deleted memory ไม่เข้า gateway request body อีก
- P1-07 Hidden preview is not consent: แยก latest/reviewed state
  ตัวชี้ความจำข้างช่องพิมพ์แสดง "ยังไม่ได้ตรวจ" ปฏิเสธ = ไม่ส่ง
  คืนข้อความที่พิมพ์
- P1-08 Revision-bound approval: สร้าง context ใหม่และตรวจซ้ำหลัง
  ยืนยันก่อน gateway request ชุดที่จะส่งเปลี่ยน = approval เดิมหมดผล
  ขอยืนยันใหม่ มีเพดานรอบกันวงวน
- ผลทดสอบ: `npm test` ผ่าน 75 ข้าม browser opt-in 4 (ไม่นับเป็นผ่าน)
  เบราว์เซอร์จริง Chromium ผ่าน 4/4 `npm run check` ผ่าน CI ดูใน PR #6
- Assertion ที่เปลี่ยนพร้อมเหตุผล: P1-04 delete-during-migration
  เดิมคาด list เหลือ 1 (คือบั๊ก resurrection) ตอนนี้คาด 0;
  browser cross-tab เดิมถือว่า DOM sync = เห็นแล้ว ตอนนี้ต้องยืนยันก่อนส่ง
- ไม่ merge main ไม่ deploy ไม่ใช้เครดิตจริง ไม่เลือก LICENSE ไม่เริ่ม Stage 3
- พร้อม Final Review เพื่อพิจารณาอนุมัติ Stage 3

## Stage 2.4 Final Verification (HOLD FINAL APPROVAL)

- P1-06 Finalize race: activation เป็นขั้นตอนสุดท้ายหลัง journal +
  ลบต้นฉบับที่ตรวจแล้วเท่านั้น อีกแท็บอ่าน/ส่งสำเนาก่อนตรวจเสร็จไม่ได้
  crash หลังลบต้นฉบับกู้คืนจาก journal finalize ครั้งเดียว
  save/delete intent ที่รอ lock ระหว่าง migration supersede สำเนาที่ย้าย
- P1-07/P1-08 Approval integrity: approval ผูกกับเนื้อหาความจำที่ส่งจริง
  แบบ exact comparison ไม่ใช้ hash 32-bit อีก query/scope เปลี่ยนจนเลือก
  ความจำที่ยังไม่ตรวจ = ต้องยืนยันใหม่ ตรวจซ้ำครั้งสุดท้ายที่ dispatch
  boundary แล้วเรียก dispatch ทันทีโดยไม่มี await คั่น ปฏิเสธ = ไม่ dispatch
- ผลทดสอบ: `npm test` ผ่าน 84 ข้าม browser opt-in 4 (ไม่นับเป็นผ่าน)
  เบราว์เซอร์จริง Chromium ผ่าน 4/4 `npm run check` ผ่าน Docker/CI ดูใน PR #6
  (เครื่องท้องถิ่นไม่มี Docker ยืนยันจาก CI เท่านั้น)
- Assertion ที่เปลี่ยนพร้อมเหตุผล: typing query ใหม่สถานะเดิมเดิมคาด
  ไม่ต้องยืนยัน ตอนนี้ชุดที่ส่งต่างจากที่ตรวจ = ต้องยืนยันตาม requirement
- LICENSE เสนอ Apache-2.0 แต่ยังไม่อนุมัติ ไม่เพิ่มไฟล์ รอ Final Approval
  จากมังคุด ไม่ merge ไม่เริ่ม Stage 3

## Stage 3.1 MVP

- ส่ง SYDEAR Gateway First, timeout รวม, ComputeProvider `none`/`instabox`
- InstaBox ใช้คีย์ `ibk_...` ผ่านหัวข้อ `X-API-Key` และตัวแปร `INSTABOX_API_KEY`
- เทสต์ mock ทั้งหมด ไม่ใช้เครดิตจริง
- `npm test` ผ่าน 91, ข้าม browser opt-in 4, `npm run check` ผ่าน
