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
- **Agent memory เป็น private โดยค่าเริ่มต้น** ความจำผูก `ownerId + agentId`
  agent อื่นอ่านไม่ได้แม้ owner เดียวกัน
- **Shared memory ต้องกำหนดสิทธิ์อย่างชัดเจน** เป็นรายการ grant แยก
  (memoryId/scope → agentId ที่อ่านได้) ผู้ใช้สร้าง/เพิกถอนเองเท่านั้น
  ไม่มี shared โดยปริยาย และยังต้องผ่าน memory consent Stage 2.4 ทุกครั้ง
  ที่เนื้อหาที่ส่งต่างจากที่ตรวจแล้ว
- **Legacy memory migration policy**: ความจำเดิมก่อนมี agent profile
  ย้ายเป็นของ agent ค่าเริ่มต้นตัวเดียวที่สร้างตอนอัปเกรด (เจ้าของเดิม)
  ไม่เปิดให้ agent ที่สร้างใหม่ภายหลังอ่านอัตโนมัติ ผู้ใช้ต้อง grant เอง
  หากต้องการแชร์ ความเข้ากันได้เดิมคงอยู่เพราะ agent ค่าเริ่มต้นคือ
  ตัวตนเดิมของผู้ใช้ ไม่ใช่การเปิดข้อมูลให้ทุก agent
- **Agent ID จาก UI ไม่ใช่หลักฐาน authorization** ทุก storage access
  ต้องตรวจ owner และ agent scope ที่ชั้น storage/application service
  ไม่เชื่อ agentId ที่ channel/UI ส่งมาโดยไม่ตรวจสิทธิ์ของ owner นั้น
- session ผูก agentId + channel ลบ agent ต้องถามยืนยันและระบุชัดว่า
  ลบ session/memory ของ agent นั้นหรือไม่ แยกจากการลบประวัติแชทรายห้อง
- skill/MCP connection ผูก agent ได้หลายตัว แต่ permission และ
  descriptor generation แยกตาม agent การอนุมัติของ agent หนึ่งใช้แทนอีกตัวไม่ได้
- usage/budget นับแยก agent และรวมระดับ owner ได้

## Tool Permissions

- **Read-only**: อนุญาตถาวรได้ (`allow_readonly`) ภายใต้ scope ที่ชัดเจน
  (agent + เครื่องมือ + ปลายทาง) และเพิกถอนได้ทุกเมื่อ
- **External side effects** (เขียน/ลบ/ส่ง/จ่าย/เรียกปลายทางภายนอก):
  ต้องยืนยันรายครั้งเสมอ ไม่อนุญาตถาวรใน Stage 3
- **Unknown tool capabilities**: default deny จนกว่าจะจำแนกได้
- **ห้ามเชื่อคำประกาศ read-only จาก MCP server โดยอัตโนมัติ** การจำแนก
  read-only ต้องมาจากนโยบายผู้ใช้/รายการที่ตรวจแล้วของระบบ ไม่ใช่
  annotation ที่ server ประกาศเอง server เปลี่ยนพฤติกรรมภายหลังได้
- การอนุมัติผูก descriptor (ชื่อ ปลายทาง generation) และอาร์กิวเมนต์
  เปลี่ยน descriptor, destination หรือ arguments ต้องตรวจสอบและ
  ขออนุมัติใหม่ การอนุมัติเดิมหมดผลเมื่อเครื่องมือถูกปิดหรือเปลี่ยนปลายทาง
- **Provider consent มีผลตั้งแต่ Stage 3.1** (ดู provider-spec.md)
  ไม่รอ Stage 3.4

## Usage Limits & Budget Policy

- เพดานต่อเทิร์นคงเดิม (8 รอบ/8 เครื่องมือ) เป็นเพดานงาน ไม่ใช่เพดานเงิน
- budget ต่อ agent: เพดานโทเคน/ค่าใช้จ่ายต่อวันและต่อเดือน (ตั้งได้ ปิดได้)
- **Budget Reservation**: ก่อน dispatch ทุกครั้งต้อง reserve งบตาม
  ค่าประมาณสูงสุดของเทิร์นนั้น (atomic ต่อ owner/agent) ป้องกัน
  concurrent requests ใช้เครดิตเกินเพดานรวมกัน เมื่อจบเทิร์น
  reconcile reservation กับ actual usage คืนส่วนต่างเฉพาะส่วนที่ยืนยันได้
- แยก **estimated usage** (ตอน reserve) ออกจาก **actual usage**
  (ที่ provider รายงาน) ในระเบียนและ UI ห้ามแสดงค่าประมาณเป็นยอดจริง
- usage ไม่ทราบ (provider ไม่รายงาน) หรือเทิร์นขาดกลางทาง/interrupted:
  บันทึก `unknown` **ห้ามคืน reservation อัตโนมัติ** หากยังยืนยัน
  ค่าใช้จ่ายไม่ได้ ค้าง reservation ไว้พร้อมสถานะให้ผู้ใช้ตรวจ/ปล่อยเอง
  ห้ามเดาตัวเลขตัดงบ
- **Strict budget fail-closed**: หากเปิด strict แต่คำนวณเพดานค่าใช้จ่าย
  ของเทิร์นไม่ได้ (ไม่รู้ราคา/ไม่รู้ max tokens) ให้ปฏิเสธ dispatch
  พร้อมเหตุผลไทย ไม่ส่งแล้วค่อยลุ้น
- fallback และ retry ทุกครั้งเป็น dispatch ใหม่ ต้อง reserve ใหม่และ
  ผ่าน budget policy เดิม ห้ามหลบเพดานด้วยการสลับปลายทางหรือยิงซ้ำ
- ถึงเพดาน: ปฏิเสธเทิร์นใหม่พร้อมข้อความไทยบอกเพดานและวิธีแก้
  ห้ามสลับไป provider/model อื่นเองเพื่อเลี่ยงเพดาน
