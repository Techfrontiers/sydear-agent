# Provider Specification

## หลักการ

- Core Agent ไม่ hardcode ผู้ให้บริการ ชื่อโมเดล base URL หรือรูปแบบคีย์
- SYDEAR Gateway เป็น provider ค่าเริ่มต้นที่ลงทะเบียนไว้ ไม่ใช่กรณีพิเศษในโค้ดแกน
- ทุกปลายทางใหม่ต้องมาจากการตั้งค่าของผู้ใช้อย่างชัดเจน fallback ห้ามเปลี่ยนปลายทางเอง

## Provider Adapter Interface (สัญญาเชิงออกแบบ)

```text
describe() -> { id, kind, displayName }
listModels(credentialRef?) -> ModelDescriptor[]   // อาจคืนค่าจาก registry ถ้า API ไม่มี
chat({ modelId, messages, tools, signal, onDelta, credential })
  -> { content, toolCalls[], usage|null, finishReason }
healthCheck(credential?) -> { ok, latencyMs, errorKind? }
```

- `credential` เป็นค่าที่ vault ฉีดตอน dispatch adapter ห้ามเก็บลง log/config/export
- ข้อความ/tool call/usage ต้อง normalize เป็นรูปกลางเดียวกับที่ `runTurn` ใช้อยู่
  (`content`, `toolCalls[{id,name,arguments}]`) เพื่อไม่เปลี่ยน API contract เดิม
- error ต้องจำแนกเป็น `auth | quota | rate_limit | timeout | network |
  invalid_request | upstream | cancelled` พร้อมข้อความไทยและขั้นตอนต่อไป
  ห้ามแนบ credential หรือ request body ที่มีข้อมูลผู้ใช้ใน error/log

## ชนิด Adapter

1. **OpenAI-compatible**: base URL กำหนดเองได้ (ค่าเริ่มต้น SYDEAR
   `https://sydear.space/v1`), `POST /chat/completions`, SSE streaming,
   tool calling ตามรูป OpenAI ใช้ SSE parser เดิมจาก `src/gateway.js`
   เป็นฐาน แต่ย้าย base URL/โมเดล/error mapping ออกเป็น config ของ provider
2. **Native Provider Adapter**: สำหรับ API ที่รูปต่างออกไป แปลง
   request/response/stream/tool/usage ให้เป็นรูปกลาง ห้ามรั่วรูปเฉพาะเจ้าเข้า Core

## Provider Registry

ระเบียน provider (ไม่มี credential): `id, kind, displayName, baseUrl,
enabled, credentialRef, modelIds[], fallbackPolicy, rateLimit, createdAt, updatedAt`
- หลาย API key ต่อ provider: credential หลายรายการอ้างด้วย `credentialRef`
  เลือกใช้ตามนโยบายที่ผู้ใช้ตั้ง (เช่น เรียงลำดับ) ห้ามสุ่มข้ามบัญชีโดยไม่ตั้งค่า
- health check: ยิงคำขอเล็กสุดเท่าที่จำเป็น แยกผล `auth/quota` ออกจาก
  `rate_limit/network` ผลชั่วคราวห้ามปิด provider ถาวรอัตโนมัติ
- rate limit management: เก็บเพดานต่อ provider/credential (requests/min,
  concurrent) นับในหน่วยความจำต่อ process เป็นขั้นแรก เคารพ `Retry-After`
  เมื่อมี และรายงานสถานะให้ UI โดยไม่เปิดเผยคีย์

## Fallback

- ปิดเป็นค่าเริ่มต้น เปิดได้เฉพาะรายการปลายทางที่ผู้ใช้อนุมัติล่วงหน้าเป็นรายคู่
  (provider+model ต้นทาง → ปลายทาง) เพราะข้อมูลบทสนทนาจะไปปลายทางใหม่
- fallback ได้เฉพาะก่อนเริ่ม stream คำตอบและก่อน side effect ใด ๆ
  หาก stream เริ่มแล้วหรือเครื่องมือทำงานแล้ว ห้าม replay อัตโนมัติ
- ทุกครั้งที่ fallback ต้องบันทึก usage/event และแจ้งผู้ใช้ว่าใช้ปลายทางสำรอง
- memory consent ผูกกับเนื้อหาที่ส่ง หากปลายทางเปลี่ยนหลังยืนยัน ต้องยืนยันใหม่

## Model Capability Registry

ดู `data-model.md` โมเดลแต่ละตัวประกาศ: context window, streaming,
tool calling, vision/audio (ถ้ามี), reasoning effort ที่รองรับ, ราคา/หน่วย
(ถ้ารู้), สถานะยืนยันจริง (verified/unverified) UI ห้ามเสนอเครื่องมือให้
โมเดลที่ประกาศว่าไม่รองรับ tool calling และต้องเตือนเมื่อยังไม่ยืนยันจริง
โมเดล SYDEAR เดิม 9 ตัวคงอยู่ครบ สถานะ tool calling รายตัวยัง unverified
จนกว่าจะทดสอบจริงแบบจำกัดเครดิตโดยได้รับอนุญาต
