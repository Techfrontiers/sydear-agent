# Roadmap — Stage 3 (ฉบับปรับปรุงโดยแพนด้า)

ทุกช่วง: branch แยก + PR, mock เป็นหลัก, ไม่ใช้เครดิตจริง/ไม่เรียก InstaBox จริงใน CI,
ไม่ deploy production โดยไม่มีคำสั่งแยก, เอกสารและเทสต์อัปเดตทุกช่วง

## 3.1 MVP ที่ใช้งานได้จริง (ส่งก่อน)

**เป้าหมาย:** ผู้ใช้ไทยเปิดเว็บหรือ Telegram ใส่คีย์ SYDEAR Gateway แล้วใช้งานได้ทันที
และเลือกต่อเครื่อง InstaBox ของตัวเองได้ถ้าต้องการ

Scope:
- Web UI + Telegram Bot ใช้ SYDEAR Gateway เป็นค่าเริ่มต้น (`https://sydear.space/v1`) คีย์เดียว
- `ComputeProvider` interface + `none` (ค่าเริ่มต้น) + `instabox` adapter (mock ในเทสต์)
- เครื่องมือ compute ใน agent loop ผ่าน approval รายครั้ง เฉพาะเมื่อ provider ไม่ใช่ `none`
- Timeout ตาม architecture.md หัวข้อ 6: LLM 90 วิ/คำขอ, tool/compute 180 วิ/ขั้น, ทั้งเทิร์น 10 นาที
  ใช้เหมือนกันทั้ง Web และ Telegram
- Secret hygiene: env file 600, ไม่มี secret ใน git, ไม่บังคับ master password ตอนเปิด
- คู่มือภาษาไทย: เริ่มใช้ SYDEAR Gateway และสมัคร InstaBox free tier + ใส่ `INSTABOX_API_KEY`
- LICENSE AGPL-3.0 (ทำแล้วบน `main`)

Dependencies: `main` หลัง merge PR #1–#6

Acceptance:
- ผู้ใช้เดิมอัปเกรดแล้วคุยต่อได้ด้วยคีย์/โมเดล/ความจำ/session เดิม
- ค่าเริ่มต้น `compute = none` แชท/ความจำ/สกิล/MCP ทำงานครบ ไม่มีเครื่องมือ compute โผล่
- เลือก `instabox` แล้ว wake → exec → read/write file → screenshot → pause ทำงานผ่าน mock
- คีย์ SYDEAR และ `INSTABOX_API_KEY` ไม่ปรากฏใน log/error/export/prompt
- timeout ตรงตามข้อกำหนดทั้งสองช่องทาง
- เทสต์เดิม Stage 1–2.4 ผ่านครบ ไม่ลดจำนวน

Tests: unit mock สำหรับ provider/compute/timeout/redaction, Telegram mock, browser opt-in, CI + Docker

Rollback: ปิด compute (`none`) และกลับ timeout เดิมได้ด้วย config; branch แยกถอยได้

## 3.2 Compute เพิ่มเติม
- `local` provider (เครื่องผู้ใช้ / Docker / BYOC ตาม docs/BYOC.md), หน้า Computer ในเว็บ
- Telegram ใช้ compute ด้วยสิทธิ์เดียวกับเว็บ

## 3.3 ตัวเลือกขั้นสูง
- Custom OpenAI-compatible endpoint ในหน้า "ขั้นสูง" พร้อม validation/consent ปลายทาง
- การเข้ารหัสคีย์ด้วยรหัสผ่านแบบ opt-in

## 3.4 Usage & Budget
- บันทึก usage ต่อเทิร์น, เพดานต่อวัน/เดือนแบบง่าย, แสดง unknown เมื่อ provider ไม่รายงาน

## 3.5 Agent Profiles (เมื่อจำเป็น)
- หลาย agent ต่อเจ้าของ, แยก session/memory ตาม agent; shared memory grants ทำเมื่อมีหลาย agent จริง

## 3.6 Integration & Regression
- ชุดทดสอบรวม, browser multi-tab, Telegram, Docker/CI, handoff
- ทดสอบโมเดลจริง 9 ตัวเฉพาะเมื่อเจ้าของอนุมัติวงเงินเครดิต
