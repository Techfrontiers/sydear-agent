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
