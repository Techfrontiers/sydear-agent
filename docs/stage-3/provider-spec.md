# LLM Provider Specification (SYDEAR Gateway First)

## หลักการ

- **SYDEAR Gateway (`https://sydear.space/v1`) เป็นค่าเริ่มต้น** ผู้ใช้ใช้คีย์เดียว เครดิตเดียว
- Custom OpenAI-compatible endpoint เป็น **ตัวเลือกขั้นสูง** ที่ปิดอยู่เป็นค่าเริ่มต้น
- ไม่มี fallback ข้ามปลายทางอัตโนมัติใน MVP ปลายทางเปลี่ยนได้จากการตั้งค่าของผู้ใช้เท่านั้น

## Interface (เล็กที่สุดที่พอใช้)

```text
chat({ modelId, messages, tools, signal, onDelta })
  -> { content, toolCalls[], usage|null, finishReason }
listModels() -> ModelDescriptor[]   // ใช้รายการในโค้ดถ้า API ไม่มี
```

- ผลลัพธ์ normalize เป็นรูปเดิมที่ `runTurn` ใช้ (`content`, `toolCalls[{id,name,arguments}]`)
  ไม่เปลี่ยน API contract
- error จำแนก `auth | quota | rate_limit | timeout | network | invalid_request | upstream | cancelled`
  พร้อมข้อความไทย ห้ามแนบคีย์หรือ body ที่มีข้อมูลผู้ใช้
- timeout ต่อคำขอ LLM = 90 วินาที (architecture.md หัวข้อ 6)

## ค่าเริ่มต้น

```text
provider = sydear
baseUrl  = https://sydear.space/v1
models   = โมเดล SYDEAR เดิม 9 ตัว (glm-5.3-flash ค่าเริ่มต้น)
```

คีย์ SYDEAR เก็บแยกจาก config และไม่ถูก log/export

## Custom OpenAI-compatible endpoint (ขั้นสูง)

- ใช้ adapter เดียวกัน เปลี่ยนแค่ `baseUrl`, คีย์ และรายการโมเดล
- validation: URL ถูกรูป, remote ต้อง `https`, ปฏิเสธ URL ที่ฝัง credential, TLS ตรวจเต็ม
- ไม่ส่งคีย์ข้าม origin ผ่าน redirect; self-host ปฏิเสธ private/metadata IP เป็นค่าเริ่มต้น
  ยกเว้น local provider ที่ผู้ใช้เปิดและอนุมัติเอง
- ผู้ใช้ยืนยันปลายทาง (origin) ก่อนใช้ครั้งแรก และยืนยันใหม่เมื่อ origin เปลี่ยน
- browser เรียกตรงได้เฉพาะปลายทางที่เปิด CORS; ถ้าไม่เปิด แสดงข้อจำกัดตรง ๆ

## สิ่งที่เลื่อนออกจาก MVP

หลายคีย์ต่อ provider พร้อมนโยบายเลือกคีย์, health check/rate-limit ต่อ credential,
fallback อนุมัติรายคู่, native provider adapter, model capability registry เต็มรูปแบบ
— ทำเมื่อมีผู้ใช้ต้องการจริง

## Model Capability (คงแบบย่อ)

โมเดล SYDEAR 9 ตัวคงอยู่ สถานะ tool calling รายตัวยัง unverified จนกว่าจะทดสอบจริง
แบบจำกัดเครดิตเมื่อเจ้าของอนุมัติวงเงิน UI เตือนเมื่อยังไม่ยืนยัน
