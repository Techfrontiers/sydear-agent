# Security Model — Stage 3

## Trust Boundary

```mermaid
flowchart LR
  subgraph Trusted[เครื่องผู้ใช้ / self-host]
    UI[Web UI / Telegram process]
    CORE[Agent Core]
    VAULT[Credential Vault]
    STORE[(IndexedDB / SQLite)]
  end
  subgraph Untrusted[ภายนอก ไม่น่าเชื่อถือ]
    PROV[Model Provider]
    MCP[MCP Server]
    TOOLOUT[Tool Output]
  end
  UI --> CORE
  VAULT -. ฉีดตอน dispatch เท่านั้น .-> CORE
  CORE --> STORE
  CORE -->|เฉพาะเนื้อหาที่ยืนยันแล้ว| PROV
  CORE -->|หลังอนุมัติรายครั้ง| MCP
  MCP --> TOOLOUT
  TOOLOUT -. ถือเป็นข้อมูล ไม่ใช่คำสั่ง .-> CORE
```

เส้นแบ่งสำคัญ: credential ข้ามไปภายนอกได้เฉพาะใน header ของ request
ไปยังปลายทางที่ผู้ใช้ตั้งค่าเอง เนื้อหาบทสนทนา/ความจำข้ามไปได้เฉพาะ
ชุดที่ผู้ใช้ตรวจและยืนยันตาม Stage 2.4 ผลเครื่องมือและคำตอบโมเดล
ถือเป็นข้อมูลไม่น่าเชื่อถือ ห้ามตีความเป็นคำสั่งระบบ

## Threat Model (ย่อ)

| ภัย | ตัวอย่าง | การป้องกันที่ออกแบบ |
|---|---|---|
| คีย์รั่วผ่าน log/export/prompt | error แนบ header, export profile มีคีย์ | แยก credential ออกจาก config, redaction ชั้นกลาง, export ไม่มีฟิลด์ credential, storage ปฏิเสธฟิลด์ลับเดิม |
| ส่งข้อมูลไปปลายทางผิด | fallback เงียบ, base URL ถูกแก้ | fallback ปิดค่าเริ่มต้น อนุมัติเป็นรายคู่, แสดงปลายทางก่อนส่งเมื่อเปลี่ยน, consent ผูกปลายทาง |
| ความจำรั่วข้าม agent/owner | query ไม่ผูก agentId | owner+agent scoping ทุก query, เทสต์ isolation A/B และ agent A/B |
| เครื่องมือทำลายข้อมูล | MCP ลบไฟล์โดยไม่อนุมัติ | default deny, อนุมัติรายครั้งผูก descriptor+อาร์กิวเมนต์, generation invalidation เดิม |
| Prompt injection จาก tool output | ผลเครื่องมือสั่งให้ส่งคีย์ | tool output เป็นข้อมูล, system prompt ย้ำ, permission ไม่ขยายตามเนื้อหา |
| เผาเครดิตเงียบ | loop ไม่จบ, fallback วน | เพดานเทิร์นเดิม, budget ก่อน/หลัง dispatch, fallback ครั้งเดียวก่อน stream |
| คีย์ในเบราว์เซอร์ถูกอ่าน | XSS, เครื่องร่วม | ยอมรับข้อจำกัดปัจจุบัน: ไม่เข้ารหัส ใช้เครื่องส่วนตัว ระบุชัดใน UI; vault เข้ารหัสเป็นประเด็นตัดสินเจ้าของ |
| Replay side effect | retry หลังผลไม่ชัด | คงนโยบาย Stage 2.4: ไม่ retry อัตโนมัติเมื่อยืนยันผลครั้งก่อนไม่ได้ |

## กฎคงที่จาก Stage 2.4 (ห้ามถอย)

1. Deleted/disabled/pending memory ไม่เข้า model context
2. Hidden preview ไม่ใช่ consent; latest แยกจาก reviewed
3. Approval ผูกเนื้อหาที่ส่งจริงแบบ exact content ตรวจซ้ำที่ dispatch boundary
4. ปฏิเสธแล้วไม่มี gateway/provider request
5. Migration ไม่ลบต้นฉบับเมื่อที่เก็บไม่ถาวรหรือข้อมูลเปลี่ยนระหว่างทาง
6. Telegram offset/dedupe ไม่ replay งานที่ผลยืนยันไม่ได้

## Credential Handling

- ระเบียน provider/agent/session/memory/export ห้ามมีค่า credential
  มีเพียง `credentialRef` ชี้ไป vault
- vault ขั้นแรก: browser localStorage เดิม (ไม่เข้ารหัส ระบุข้อจำกัด)
  และ env file 600 สำหรับ self-host ตามเดิม การเข้ารหัสด้วยรหัสผ่านผู้ใช้
  หรือ SYDEAR account token เป็นการตัดสินใจเจ้าของ ไม่เลือกแทนในแผนนี้
- แสดงคีย์แบบปิดบังเท่านั้น ห้ามแสดงค่าจริงซ้ำหลังบันทึก
- health check และ error ทุกชนิดต้องผ่าน redaction ก่อน log/แสดงผล
