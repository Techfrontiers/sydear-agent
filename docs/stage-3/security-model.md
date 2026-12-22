# Security Model — Stage 3 (ฉบับปรับปรุงโดยแพนด้า)

แนวทาง: ความปลอดภัยที่ใช้งานได้จริงสำหรับผู้ใช้ทั่วไป ไม่บังคับถาม master password ทุกครั้งที่เปิด

## Trust Boundary

```mermaid
flowchart LR
  subgraph Trusted[เครื่องผู้ใช้ / self-host]
    UI[Web UI / Telegram process]
    CORE[Agent Core]
    VAULT[Key storage<br/>แยกจาก config]
    STORE[(IndexedDB / SQLite)]
  end
  subgraph Untrusted[ภายนอก ไม่น่าเชื่อถือ]
    PROV[Model Provider]
    MCP[MCP Server]
    TOOLOUT[Tool Output]
  end
  UI --> CORE
  VAULT -. ใช้ตอนส่ง request เท่านั้น .-> CORE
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
| คีย์ในเบราว์เซอร์ถูกอ่าน | XSS, เครื่องร่วม | คง CSP, ไม่โหลดสคริปต์ภายนอก, แสดงคีย์แบบปิดบัง, ปุ่มลบคีย์; เข้ารหัสด้วยรหัสผ่านเป็นตัวเลือก (opt-in) สำหรับเครื่องใช้ร่วม |
| คีย์เครื่องรั่วเข้า prompt/เครื่องที่รัน | compute tool ส่ง config | แยก `INSTABOX_API_KEY` จากคีย์ SYDEAR, ฉีดเฉพาะ header ไป `api.instabox.sh`, ไม่ส่งเข้าเครื่องหรือ prompt |
| คำสั่งบนเครื่องทำลายข้อมูล | โมเดลสั่ง `rm`/เขียนไฟล์ | compute ที่เปลี่ยนสถานะต้องอนุมัติรายครั้ง แสดงคำสั่ง/ไฟล์ก่อนรัน, path จำกัดใน workspace |
| เครื่องค้างเปิดเปลือง free tier | ลืม pause | auto-pause เมื่อว่าง, แสดงสถานะเครื่อง, ปุ่มพัก |
| SSRF ผ่าน custom base URL | self-host ชี้ไป metadata IP/LAN | ปฏิเสธ private/link-local/metadata เป็นค่าเริ่มต้น ตรวจ IP หลัง resolve ทุกการเชื่อม local provider ต้องอนุมัติชัดเจนแยกธง |
| DNS rebinding | host สาธารณะ resolve เป็น IP ภายในภายหลัง | ตรวจ IP ที่เชื่อมจริง ผูก/ตรวจซ้ำหลัง resolve และทุก redirect |
| Redirect ข้าม origin | provider ตอบ 302 ไปปลายทางอื่นพร้อม header | ห้ามส่ง credential ข้าม origin ผ่าน redirect ปฏิเสธ redirect ข้าม origin สำหรับ request มี credential เป็นค่าเริ่มต้น |
| Credential forwarding | fallback/health check ส่งคีย์ผิดเจ้า | credential ผูก provider+origin ฉีดเฉพาะปลายทางที่ตั้งค่าและยืนยันแล้ว |
| Base URL / TLS ปลอม | URL ฝัง credential, ใบรับรองผิด | validate URL, https สำหรับ remote, TLS validation เต็ม ไม่มี insecure mode |
| CORS หลอกให้ลดความปลอดภัย | แนะนำปิด CORS/ใช้ proxy ไม่รู้จัก | แสดงข้อจำกัดตรง ๆ ทางเลือกเฉพาะ self-host proxy ที่ผู้ใช้ควบคุมพร้อม SSRF guard |
| Prompt injection จาก provider/tool | คำตอบ/ผลเครื่องมือสั่งส่งคีย์หรือเปลี่ยนปลายทาง | ถือเป็นข้อมูลไม่น่าเชื่อถือ ไม่ขยาย permission ไม่เปลี่ยนปลายทาง tool call ผ่าน policy เดิม |
| Concurrent budget overspend | ยิงพร้อมกันหลายเทิร์นเกินเพดาน | Budget Reservation แบบ atomic ก่อน dispatch reconcile กับ actual ห้ามคืน reservation เมื่อ usage ไม่ยืนยัน |
| Replay side effect | retry หลังผลไม่ชัด | คงนโยบาย Stage 2.4: ไม่ retry อัตโนมัติเมื่อยืนยันผลครั้งก่อนไม่ได้ |

## กฎคงที่จาก Stage 2.4 (ห้ามถอย)

1. Deleted/disabled/pending memory ไม่เข้า model context
2. Hidden preview ไม่ใช่ consent; latest แยกจาก reviewed
3. Approval ผูกเนื้อหาที่ส่งจริงแบบ exact content ตรวจซ้ำที่ dispatch boundary
4. ปฏิเสธแล้วไม่มี gateway/provider request
5. Migration ไม่ลบต้นฉบับเมื่อที่เก็บไม่ถาวรหรือข้อมูลเปลี่ยนระหว่างทาง
6. Telegram offset/dedupe ไม่ replay งานที่ผลยืนยันไม่ได้

## Credential Handling

- ไม่มี secret ใน git: `.env` อยู่นอก repo, `.env.example` มีเฉพาะ placeholder
- Self-host/Telegram: อ่านจาก environment หรือไฟล์ env สิทธิ์ `600` (Docker ใช้ volume `/data`)
- Web: เก็บคีย์ในที่เก็บของเบราว์เซอร์ตามเดิม **ไม่บังคับ master password ทุกครั้งที่เปิดแอป**
  การเข้ารหัสด้วยรหัสผ่าน (Web Crypto AES-GCM) เป็นตัวเลือกเปิดเอง
- แยกคีย์ตามหน้าที่: คีย์ SYDEAR Gateway, คีย์ custom endpoint (ขั้นสูง), `INSTABOX_API_KEY`
  ต่างส่งไปเฉพาะปลายทางของตัวเอง
- ระเบียน config/session/memory/export ไม่มีค่าคีย์; storage เดิมปฏิเสธฟิลด์ลับ
- แสดงคีย์แบบปิดบังเท่านั้น; error/log ผ่าน redaction
- SYDEAR Account Token เป็น optional future integration ไม่ใช่ dependency บังคับ

## Permission Policy (สรุป)

Read-only อนุญาตถาวรได้ภายใต้ scope ชัดเจนและเพิกถอนได้ external side
effects ยืนยันรายครั้ง unknown capabilities default deny ห้ามเชื่อ
คำประกาศ read-only จาก MCP server โดยอัตโนมัติ เปลี่ยน descriptor/
destination/arguments ต้องอนุมัติใหม่ provider consent มีผลตั้งแต่
Stage 3.1 รายละเอียดใน agent-spec.md และ provider-spec.md
