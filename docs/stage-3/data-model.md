# Data Model — Stage 3

ต่อยอด storage layer เดิม (schema รุ่น 2, JSON record store,
primary key `(collection, owner, id)`) เพิ่ม collection ใหม่โดย
migration รุ่น 3 แบบเติมอย่างเดียว ไม่แก้ระเบียนเดิม ข้อมูลรุ่นใหม่กว่า
โปรแกรมยังปฏิเสธแทนเขียนทับตามเดิม

## Collections ใหม่

| Collection | Owner key | เนื้อหาหลัก | หมายเหตุ |
|---|---|---|---|
| `providers` | ownerId | id, kind, displayName, baseUrl, enabled, credentialRefs[], fallbackPairs[], rateLimit | ไม่มีค่า credential |
| `models` | ownerId หรือ `system` | providerId, modelId, capabilities, pricing?, verifiedStatus | ค่าเริ่มต้นจาก registry ในโค้ด ผู้ใช้แก้ทับได้ |
| `agents` | ownerId | profile ตาม agent-spec | ไม่มี credential |
| `usage` | ownerId | agentId, sessionId, providerId, modelId, tokensIn/out?, cost?, status, at | usage ไม่ทราบ = null ไม่เดา |
| `credentials` | ownerId | เฉพาะ metadata: ref, label, providerId, accountId, createdAt, lastHealth | ค่าจริงอยู่ Encrypted Vault แยก ไม่ลง collection นี้ |
| `memoryGrants` | ownerId | memoryId/scope, granteeAgentId, grantedAt | shared memory เฉพาะ grant ชัดเจนเท่านั้น |
| `budgetReservations` | ownerId | agentId, turnId, estimatedTokens/cost, status (reserved/reconciled/unknown/held), actualUsageRef? | reserve ก่อน dispatch ห้ามคืนอัตโนมัติเมื่อ usage ไม่ยืนยัน |

ระเบียนเดิมเพิ่มฟิลด์แบบ optional: `sessions.agentId`,
`turns.providerId/modelId/usageRef`, `memories.agentId`
(แก้ให้ตรง agent-spec.md: **agent memory เป็น private โดยค่าเริ่มต้น**
ไม่มีความหมาย "ว่าง = ใช้ร่วม" อีกต่อไป)

- Legacy memory ที่ไม่มี agentId: migration กำหนดให้ agent ค่าเริ่มต้น
  ตัวเดียวตอนอัปเกรด ไม่เปิดให้ agent ใหม่ภายหลังอ่านอัตโนมัติ
  แชร์ต่อได้เฉพาะผ่าน `memoryGrants` ที่ผู้ใช้สร้างเอง
- ทุก storage access ตรวจ `ownerId + agentId` ที่ชั้น storage/application
  agent ID จาก UI ไม่ใช่หลักฐาน authorization ต้องตรวจสิทธิ์ owner ทุกครั้ง
- usage แยก estimated (จาก reservation) กับ actual (provider รายงาน)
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

- รุ่น 2 → 3: สร้าง collection ใหม่ + agent profile ค่าเริ่มต้นหนึ่งตัว
  ผูก session/memory เดิมแบบไม่ย้ายข้อมูล รันซ้ำได้ (idempotent)
- โปรแกรมรุ่นเก่าเปิดข้อมูลรุ่น 3 ต้องปฏิเสธอย่างปลอดภัยตามพฤติกรรมเดิม
  rollback คือกลับไปใช้ branch เดิมกับสำเนาข้อมูลก่อน migration
  จึงต้องสำรองก่อน migration จริงและทดสอบกู้คืนใน Stage 3.3
- export: profile/provider/model/usage export ได้ credential export ไม่ได้
  import ต้องตรวจรูปและปฏิเสธฟิลด์ลับเหมือน storage layer เดิม
