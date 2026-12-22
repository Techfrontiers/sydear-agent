# Stage 3.0 — Architecture Audit & Target Architecture

สถานะ: เอกสารวางแผนเท่านั้น ยังไม่เริ่ม production implementation
ฐาน: ปลาย PR #6 `9c489f2` (`stage-2/data-integrity-reliability`)
ข้อเท็จจริงตอนเริ่มงาน: PR #2–#6 ยังไม่ merge เข้า `main` และไม่มีหลักฐาน
Final Approval ในบริบทงานนี้ จึงไม่ merge เอง branch นี้ต่อจากปลาย PR #6

## 1. ระบบปัจจุบัน (audit)

| ส่วน | ไฟล์ | ใช้ต่อได้ | ข้อจำกัด / technical debt |
|---|---|---|---|
| Agent loop | `src/agent.js` | ใช่ เป็นแกนกลาง ฉีด chat/registry/approval/history ได้ เพดาน 8 รอบ/8 เครื่องมือ ไม่ commit เทิร์นที่ขัดจังหวะ | `chat` ยังเป็นฟังก์ชันหลวม ไม่มี provider/model identity, usage, budget hook หรือ cancellation token ระดับงาน |
| Gateway client | `src/gateway.js` | SSE parser, timeout 180 วิ, error ไทย, tool-call delta assembly ใช้เป็นต้นแบบ OpenAI-compatible adapter | hardcode `GATEWAY_BASE` และ `MODELS` 9 ตัว, คีย์เดียว, ไม่มี capability/health/rate-limit/fallback, error mapping ผูก SYDEAR |
| Context/memory consent | `src/context.js`, `src/memory.js`, `src/legacy-migration.js` | ใช้ต่อทั้งชุด เป็นสัญญาความปลอดภัย Stage 2.4: exact-content approval, reviewed/latest แยกกัน, pending ไม่เข้า context, dispatch-boundary revalidation | scope ยังเป็นข้อความอิสระ ยังไม่ผูก agent profile; relevance เป็น keyword |
| Storage | `src/storage.js`, IndexedDB/SQLite/memory adapters | ใช้ต่อ owner-scoped, transaction จริง, ปฏิเสธฟิลด์ลับ, migration รุ่น 2 | JSON record store, owner ยังเป็น `web-user`/owner เดียว, ไม่มี credential vault, ไม่มี agent/provider collections |
| Sessions | `src/sessions.js` | ใช้ต่อ atomic append, dedupe, owner+channel isolation | session ยังไม่ผูก agentId/provider/model snapshot |
| Tools/MCP/skills | `src/tools.js`, `src/mcp.js`, `src/skills.js` | descriptor-bound approval, generation invalidation, remote HTTPS MCP | skill ติดเครื่อง 2 ตัว, ไม่มี registry/permission policy ต่อ agent, MCP ไม่มี stdio/OAuth/reconnect |
| Web UI | `index.html`, `src/app.js` | โทนสว่างพาสเทลม่วง, memory indicator, cross-tab sync | app.js เป็นตัวประกอบทุกอย่าง (475 บรรทัด), owner/model/key เป็นค่าเดี่ยวใน localStorage ไม่เข้ารหัส, native confirm/prompt |
| Telegram | `channels/telegram.js` | single-owner, offset/dedupe/replay policy ที่ทดสอบแล้ว | process เดียวต่อ token, โมเดล/คีย์จาก env ชุดเดียว, ไม่มี agent profile |
| Tests/CI | `test/*.js`, GitHub Actions | 84 unit + 4 browser opt-in, mock ทั้งหมด, Docker smoke | ยังไม่ทดสอบ provider จริง/tool calling รายโมเดล |

หลักการ: ไม่รื้อส่วนที่ผ่านการทดสอบ Stage 2.4 โดยเฉพาะ memory consent,
transaction isolation, Telegram replay policy การเปลี่ยนแปลง Stage 3 ต้อง
เพิ่มชั้นรอบแกนเดิมและคงพฤติกรรมเดิมเป็นค่าเริ่มต้น (single agent,
SYDEAR Gateway, โมเดลเดิม 9 ตัว) จนกว่าผู้ใช้จะตั้งค่าเอง

## 2. สถาปัตยกรรมเป้าหมาย

ชั้นจากนอกเข้าใน: Channel (Web/Telegram) → Application Service
(agent profile, session, memory consent, permission, budget) →
Agent Core (`runTurn` เดิม) → Provider Adapter Interface →
OpenAI-compatible / Native adapter → ปลายทางภายนอก
Credential อยู่ชั้นแยกและถูกฉีดเข้า adapter ตอน dispatch เท่านั้น
Core ไม่รู้จักชื่อผู้ให้บริการ โมเดล หรือรูปแบบคีย์ใด ๆ

```mermaid
flowchart TB
  subgraph Channels
    WEB[Web UI]
    TG[Telegram]
  end
  subgraph App[Application Service]
    PROFILE[Agent Profile]
    CONSENT[Memory Consent<br/>Stage 2.4]
    PERM[Permission Policy<br/>default deny]
    BUDGET[Usage & Budget]
    SESSION[Sessions]
  end
  CORE[Agent Core<br/>runTurn]
  REG[Provider Registry]
  MREG[Model Capability Registry]
  VAULT[Credential Vault<br/>แยกจาก config]
  subgraph Adapters
    OAI[OpenAI-compatible Adapter]
    NAT[Native Provider Adapter]
  end
  EXT1[SYDEAR Gateway<br/>ค่าเริ่มต้น]
  EXT2[Custom Base URL]
  EXT3[Native Provider API]
  TOOLS[Skills / MCP Tools]
  STORE[(Storage<br/>IndexedDB / SQLite)]

  WEB --> App
  TG --> App
  PROFILE --> CORE
  CONSENT --> CORE
  PERM --> CORE
  BUDGET --> CORE
  SESSION --> STORE
  PROFILE --> STORE
  CORE --> REG
  REG --> MREG
  REG --> OAI
  REG --> NAT
  VAULT -. ฉีดตอน dispatch .-> OAI
  VAULT -. ฉีดตอน dispatch .-> NAT
  OAI --> EXT1
  OAI --> EXT2
  NAT --> EXT3
  CORE --> TOOLS
```

## 3. ลำดับการทำงานหนึ่งเทิร์น

```mermaid
sequenceDiagram
  actor U as ผู้ใช้
  participant CH as Channel
  participant APP as Application Service
  participant CORE as Agent Core
  participant AD as Provider Adapter
  participant P as Provider
  U->>CH: ส่งข้อความ
  CH->>APP: agentId + sessionId + text
  APP->>APP: โหลด profile, ตรวจ permission/budget
  APP->>APP: สร้าง context + memory consent (exact content)
  alt ความจำยังไม่ตรวจหรือเปลี่ยน
    APP-->>U: แสดงชุดที่จะส่ง ขอยืนยัน
    U-->>APP: ยืนยัน / ปฏิเสธ
  end
  APP->>CORE: runTurn(chat=adapter.chat, registry, approval)
  CORE->>AD: chat(messages, tools, signal)
  AD->>P: request (credential ฉีดที่นี่เท่านั้น)
  P-->>AD: stream deltas / tool calls / usage
  AD-->>CORE: normalized result
  opt tool call
    CORE->>APP: ขออนุมัติตาม permission policy
    APP-->>CORE: อนุมัติ / ปฏิเสธ
  end
  CORE-->>APP: คำตอบ + usage
  APP->>APP: บันทึก session/usage แบบ atomic, ตัดงบ
  APP-->>U: คำตอบ
```

## 4. ขอบเขต Stage 3

ทำ: provider/model registry, agent profiles, permission/isolation,
usage/budget, integration tests ไม่ทำ: production deploy, เปลี่ยน API
contract เดิมโดยพลการ, เพิ่ม dependency โดยไม่มีเหตุผล, LICENSE
(รอเจ้าของอนุมัติ), skill registry เต็มรูปแบบ, BYOC implementation
