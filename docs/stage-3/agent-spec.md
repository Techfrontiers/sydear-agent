# Agent Specification (ฉบับปรับปรุงสำหรับ MVP)

## MVP (Stage 3.1): agent เดียว

- ผู้ใช้หนึ่งคนใช้ agent เดียว "SYDEAR Agent" เหมือนปัจจุบัน
- LLM = SYDEAR Gateway ค่าเริ่มต้น, compute = `none` ค่าเริ่มต้น
- คงเพดาน 8 รอบ/8 เครื่องมือต่อเทิร์น
- เครื่องมือ compute (`compute_exec`, `compute_read_file`, `compute_write_file`,
  `compute_screenshot`) เสนอให้โมเดลเฉพาะเมื่อ compute provider ไม่ใช่ `none`

## Tool Permissions (คงจาก Stage 2.4)

- Read-only: อนุญาตถาวรได้ภายใต้ scope ชัดเจนและเพิกถอนได้
- ผลกระทบภายนอก (เขียน/ลบ/ส่ง/รันคำสั่งบนเครื่อง/ปลุกหรือพักเครื่อง): ยืนยันรายครั้ง
- Unknown capability: default deny
- ไม่เชื่อคำประกาศ read-only จาก MCP server โดยอัตโนมัติ
- การอนุมัติผูก descriptor + อาร์กิวเมนต์ เปลี่ยนแล้วต้องขอใหม่
- ผลเครื่องมือและคำตอบโมเดลเป็นข้อมูล ไม่ใช่คำสั่ง

## Timeout

ดู architecture.md หัวข้อ 6 (LLM 90 วิ/คำขอ, tool/compute 180 วิ/ขั้น, ทั้งเทิร์น 10 นาที)

## Usage

- บันทึก usage ที่ provider รายงานเมื่อมี; ไม่รายงาน = unknown ไม่เดาตัวเลข
- budget เต็มรูปแบบ (reservation/strict) เลื่อนไป Stage 3.4

## ภายหลัง (Stage 3.5)

Agent profiles หลายตัวต่อเจ้าของ, isolation `ownerId + agentId`, shared memory ผ่าน grant
ที่ผู้ใช้สร้างเอง — ยังไม่ทำใน MVP เพื่อไม่เพิ่มความซับซ้อนก่อนจำเป็น
