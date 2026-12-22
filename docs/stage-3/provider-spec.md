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

## Provider Consent (มีผลตั้งแต่ Stage 3.1)

- ปลายทาง provider ใหม่หรือเปลี่ยน base URL/origin: ผู้ใช้ต้องยืนยัน
  ชัดเจนก่อน dispatch ครั้งแรก แสดง origin ปลายทางและข้อมูลที่จะส่ง
  ไม่เลื่อนไป Stage 3.4
- เปลี่ยน origin หลังยืนยัน การยืนยันเดิมหมดผล ต้องยืนยันใหม่
- fallback ไปปลายทางอื่นต้องอยู่ในคู่ที่อนุมัติล่วงหน้าเท่านั้น (ดูหัวข้อ Fallback)

## Provider Security

- **Custom base URL validation**: รับเฉพาะ URL รูปถูกต้อง scheme
  `https` สำหรับ remote เสมอ ปฏิเสธ URL ที่มี credential ฝัง
  (`user:pass@`), fragment, หรือ host ที่ resolve ไม่ได้ตอนตั้งค่า
  แสดง origin ที่ normalize แล้วให้ผู้ใช้ยืนยัน
- **TLS validation**: ตรวจใบรับรองตามมาตรฐาน ห้ามปิดการตรวจ
  (ไม่มีตัวเลือก insecure สำหรับ remote) ใบรับรองผิด/หมดอายุ = error
  ชนิด network พร้อมข้อความไทย ไม่ fallback เงียบ
- **SSRF (self-host)**: server-side request ไป provider ต้องปฏิเสธ
  ปลายทาง private/link-local/metadata IP (เช่น 169.254.169.254)
  เป็นค่าเริ่มต้น รวมถึงหลัง resolve DNS ทุกครั้งที่เชื่อมต่อใหม่
- **DNS rebinding**: resolve แล้วตรวจ IP ที่จะเชื่อมจริง ผูกการเชื่อมกับ
  IP ที่ตรวจแล้ว (หรือตรวจซ้ำหลัง resolve) ห้ามเชื่อชื่อ host อย่างเดียว
  redirect/การเชื่อมใหม่ต้องตรวจซ้ำทุกครั้ง
- **Redirect**: ห้ามส่ง credential ข้าม origin ผ่าน redirect เด็ดขาด
  redirect ข้าม origin ให้ตัด header credential ออกและถือเป็นปลายทางใหม่
  ที่ต้องยืนยัน หรือปฏิเสธเลยตามนโยบายเริ่มต้นคือปฏิเสธ redirect
  ข้าม origin สำหรับ request ที่มี credential
- **Credential forwarding**: credential ของ provider หนึ่งห้ามถูกส่งไป
  origin อื่นไม่ว่าทางใด รวมถึง fallback, health check, listModels
- **Local provider**: localhost/LAN (เช่น Ollama ในเครื่อง) เปิดได้เฉพาะ
  ตั้งค่าและอนุมัติอย่างชัดเจนแยกธง `local: true` พร้อมคำเตือน
  การเปิด local ไม่ลดมาตรฐาน remote (remote ยังบังคับ https/TLS/SSRF guard)
- **Browser CORS**: browser เรียก provider ตรงได้เฉพาะปลายทางที่เปิด CORS
  ให้ origin ของแอป หาก CORS ปฏิเสธให้แสดง error ไทยบอกข้อจำกัด
  ห้ามแนะนำให้ปิดความปลอดภัยเบราว์เซอร์ ทางเลือกคือ self-host proxy
  ที่ผู้ใช้ควบคุมเองพร้อม SSRF guard ข้างต้น
- **Prompt injection จาก provider/tool output**: คำตอบ provider และ
  ผลเครื่องมือเป็นข้อมูลไม่น่าเชื่อถือ ห้ามตีความเป็นคำสั่งระบบ ห้ามขยาย
  permission, เปลี่ยนปลายทาง, หรือเปิดเผย credential ตามเนื้อหาเหล่านั้น
  tool call ที่ provider เสนอยังต้องผ่าน permission policy เดิมทุกครั้ง
