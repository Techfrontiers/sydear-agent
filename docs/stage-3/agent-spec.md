# Agent Specification

## Agent Profile

Agent แต่ละตัวตั้งค่าแยกอิสระ เก็บเป็นระเบียนไม่มี credential:

```text
id, ownerId, name, identity, systemPrompt, personality,
providerId, modelId, memoryScope, skillIds[], mcpConnectionIds[],
toolPermissions, sessionPolicy, usageLimits, budgetPolicy,
enabled, createdAt, updatedAt, version
```

- ค่าเริ่มต้นเมื่ออัปเกรด: สร้าง profile เดียวชื่อ SYDEAR Agent ใช้
  SYDEAR Gateway + โมเดลที่ผู้ใช้เลือกไว้เดิม + สกิล/MCP/ความจำเดิม
  พฤติกรรมผู้ใช้เดิมต้องไม่เปลี่ยนโดยไม่ตั้งค่าเอง
- system prompt/personality เป็นข้อมูลผู้ใช้ แสดงและแก้ได้ export ได้
  แต่ห้ามมี credential ปน ระบบต้องเตือนหากตรวจพบรูปแบบคีย์ในข้อความ
- เปลี่ยน provider/model ของ agent มีผลเทิร์นถัดไป session เดิมเก็บ
  snapshot ของ provider/model ที่ใช้แต่ละเทิร์นเพื่อตรวจย้อนหลัง

## การแยกข้อมูล (Isolation)

- ทุก query ผูก `ownerId + agentId` ไม่มีทางอ่านข้าม agent โดยปริยาย
  ต่อยอด owner-scoping ของ storage layer เดิม ไม่สร้างทางลัดใหม่
- memory scope ของ agent กำหนดชุดความจำที่เสนอเข้า context แต่ยังต้องผ่าน
  memory consent Stage 2.4 ทุกครั้งที่เนื้อหาที่ส่งต่างจากที่ตรวจแล้ว
- session ผูก agentId + channel ลบ agent ต้องถามยืนยันและระบุชัดว่า
  ลบ session/memory ของ agent นั้นหรือไม่ แยกจากการลบประวัติแชทรายห้อง
- skill/MCP connection ผูก agent ได้หลายตัว แต่ permission และ
  descriptor generation แยกตาม agent การอนุมัติของ agent หนึ่งใช้แทนอีกตัวไม่ได้
- usage/budget นับแยก agent และรวมระดับ owner ได้

## Tool Permissions

ค่าเริ่มต้น **default deny** สำหรับเครื่องมือที่มีผลกระทบภายนอก
(เขียน/ลบ/ส่ง/จ่าย/เรียกปลายทางภายนอก) นโยบายต่อ agent ต่อเครื่องมือ:
`deny | ask | allow_readonly` การ allow แบบถาวรสำหรับเครื่องมือ
ผลกระทบภายนอกไม่อยู่ใน Stage 3 เว้นแต่เจ้าของตัดสินใจเพิ่มภายหลัง
การอนุมัติผูก descriptor เดิม (ชื่อ ปลายทาง generation อาร์กิวเมนต์)
และหมดผลเมื่อเครื่องมือเปลี่ยนปลายทางหรือถูกปิด

## Usage Limits & Budget Policy

- เพดานต่อเทิร์นคงเดิม (8 รอบ/8 เครื่องมือ) เป็นเพดานงาน ไม่ใช่เพดานเงิน
- budget ต่อ agent: เพดานโทเคน/ค่าใช้จ่ายต่อวันและต่อเดือน (ตั้งได้ ปิดได้)
  ตรวจก่อน dispatch ด้วยค่าประมาณ และตัดยอดจริงจาก usage หลังเทิร์น
- usage ที่ provider ไม่รายงานให้บันทึกเป็น `unknown` ห้ามเดาตัวเลข
  และห้ามตัดงบจากตัวเลขที่เดา แสดงให้ผู้ใช้เห็นว่าไม่ทราบ
- ถึงเพดาน: ปฏิเสธเทิร์นใหม่พร้อมข้อความไทยบอกเพดานและวิธีแก้
  ห้ามสลับไป provider/model อื่นเองเพื่อเลี่ยงเพดาน
