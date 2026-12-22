# Data Model — Stage 3 (ฉบับปรับปรุงโดยแพนด้า)

MVP เพิ่มเฉพาะสิ่งที่ต้องใช้: การตั้งค่า compute และบันทึก usage แบบง่าย ส่วนหลาย agent/หลายคีย์เลื่อนไปภายหลัง

ต่อยอด storage layer เดิม (schema รุ่น 2, JSON record store,
primary key `(collection, owner, id)`) เพิ่ม collection ใหม่โดย
migration รุ่น 3 แบบเติมอย่างเดียว ไม่แก้ระเบียนเดิม ข้อมูลรุ่นใหม่กว่า
โปรแกรมยังปฏิเสธแทนเขียนทับตามเดิม

## Collections ใหม่

| Collection | Owner key | เนื้อหาหลัก | หมายเหตุ |
|---|---|---|---|
| `providers` | ownerId | (ขั้นสูง) custom OpenAI-compatible endpoint: baseUrl, enabled | ไม่มีค่าคีย์; SYDEAR เป็นค่าเริ่มต้นไม่ต้องมีระเบียน |
| `models` | ownerId หรือ `system` | providerId, modelId, capabilities, pricing?, verifiedStatus | ค่าเริ่มต้นจาก registry ในโค้ด ผู้ใช้แก้ทับได้ |
| `agents` | ownerId | (เลื่อนไป Stage 3.5) profile หลาย agent | ไม่มี credential |
| `usage` | ownerId | agentId, sessionId, providerId, modelId, tokensIn/out?, cost?, status, at | usage ไม่ทราบ = null ไม่เดา |
| `compute` (ตั้งค่า) | ownerId | provider (`none`/`instabox`/`local`), autoPauseMinutes, workspace | ไม่มีคีย์; `INSTABOX_API_KEY` เก็บแยกตาม security-model |
| `budgetReservations` | ownerId | (เลื่อนไป Stage 3.4) | ยังไม่สร้างใน MVP |

MVP: เพิ่ม `turns.modelId/usageRef` แบบ optional ได้ ไม่ต้อง migration ที่เปลี่ยนข้อมูลเดิม
ฟิลด์ `agentId` บน sessions/memories เลื่อนไป Stage 3.5 พร้อม agent profiles

- ความจำเดิมทั้งหมดเป็นของ agent เดียวใน MVP ไม่มีการแชร์ข้าม agent
- ทุก storage access ตรวจ `ownerId` ที่ชั้น storage/application (เพิ่ม `agentId` ใน Stage 3.5)
  ค่า owner ที่ channel/UI ส่งมาไม่ใช่หลักฐาน authorization ต้องตรวจสิทธิ์ owner ทุกครั้ง
- usage เก็บค่าที่ provider รายงาน (estimated ใช้เฉพาะเมื่อมี budget ใน Stage 3.4)
  usage ไม่ทราบเก็บ null พร้อมสถานะ unknown ไม่เดาตัวเลข

## Model Capability

```text
{ providerId, modelId, contextWindow?, streaming: bool,
  toolCalling: "yes"|"no"|"unknown", vision?: bool, audio?: bool,
  reasoningEfforts?: string[], inputPricePer1M?, outputPricePer1M?,
  verified: "verified"|"unverified", source: "bundled"|"provider"|"user" }
```

โมเดล SYDEAR 9 ตัวลงทะเบียนเป็น bundled, toolCalling `unknown`
จนกว่าจะยืนยันจริงรายตัว ราคาไม่ใส่หากไม่ทราบจากแหล่งที่ตรวจได้

## Migration & Rollback

- รุ่น 2 → 3 (ถ้าจำเป็น): เพิ่ม collection `compute` แบบเติมอย่างเดียว ไม่แตะข้อมูลเดิม รันซ้ำได้
- โปรแกรมรุ่นเก่าเปิดข้อมูลรุ่น 3 ต้องปฏิเสธอย่างปลอดภัยตามพฤติกรรมเดิม
  rollback คือกลับไปใช้ branch เดิมกับสำเนาข้อมูลก่อน migration
  จึงต้องสำรองก่อน migration จริงและทดสอบกู้คืนใน Stage 3.3
- export: profile/provider/model/usage export ได้ credential export ไม่ได้
  import ต้องตรวจรูปและปฏิเสธฟิลด์ลับเหมือน storage layer เดิม
