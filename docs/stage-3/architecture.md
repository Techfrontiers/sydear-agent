# Stage 3.0 — Architecture Audit & Target Architecture

สถานะ: CONDITIONAL APPROVAL จากมังคุด (Stage 3.0 Finalization) เอกสารวางแผนเท่านั้น ยังไม่เริ่ม production implementation ของ Stage 3.1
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
| Web UI | `index.html`, `src/app.js` | โทนสว่างพาสเทลม่วง, memory indicator, cross-tab sync | app.js เป็นตัวประกอบทุกอย่าง (475 บรรทัด), owner/model/key เป็นค่าเดี่ยวใน localStorage ไม่เข้ารหัส (ย้ายเข้า Encrypted Credential Vault ใน Stage 3.1), native confirm/prompt |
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
  VAULT[Encrypted Credential Vault<br/>AES-256-GCM / env secrets]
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
  APP->>APP: โหลด profile, ตรวจ permission, reserve budget
  Note over APP: provider consent ตั้งแต่ Stage 3.1<br/>ปลายทางใหม่ต้องยืนยันก่อน dispatch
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
  APP->>APP: บันทึก session/usage แบบ atomic, reconcile reservation กับ actual usage
  APP-->>U: คำตอบ
```

## 4. ขอบเขต Stage 3

ทำ: provider/model registry, agent profiles, permission/isolation,
usage/budget, integration tests ไม่ทำ: production deploy, เปลี่ยน API
contract เดิมโดยพลการ, เพิ่ม dependency โดยไม่มีเหตุผล, LICENSE
(รอเจ้าของอนุมัติ), skill registry เต็มรูปแบบ, BYOC implementation

## 5. Encrypted Credential Vault (แนวทางหลัก)

- Browser: Web Crypto API, AES-256-GCM, กุญแจเข้ารหัส derive จาก
  master password ของผู้ใช้ (KDF เช่น PBKDF2/Argon2-wasm ตามที่เลือกตอน
  implement พร้อมพารามิเตอร์ที่บันทึกไว้) salt สุ่มเฉพาะ vault และ
  nonce สุ่มทุกครั้งที่เข้ารหัส ห้ามใช้ nonce ซ้ำกับกุญแจเดียวกัน
- Self-host: encrypted vault ไฟล์เดียวกัน หรือ environment secrets
  (env file สิทธิ์ 600 / secret manager ของเครื่อง) อย่างใดอย่างหนึ่ง
  ระบุชัดใน config ห้าม fallback เงียบไป plaintext
- ไม่เก็บ master password และ decrypted key ลง localStorage/IndexedDB
  decrypted อยู่ในหน่วยความจำเฉพาะช่วงปลดล็อก รองรับ Lock / Unlock /
  Auto-lock (หมดเวลา, ปิดแท็บ, สลับผู้ใช้) ล็อกแล้วต้องลบกุญแจจากหน่วยความจำ
- แยก credential ตาม provider + account (`credentialRef` ชี้รายการใน vault)
  รองรับลบและเปลี่ยน (rotate) รายรายการโดยไม่กระทบรายการอื่น
- Migration จาก plaintext เดิม: เข้ารหัสลง vault → ถอดรหัสตรวจเทียบค่าเดิม
  สำเร็จก่อนจึงลบต้นฉบับ plaintext ล้มเหลวกลางทางเก็บต้นฉบับไว้และ retry ได้
  ไม่สร้างรายการซ้ำ (idempotent ตาม credentialRef)
- ข้อจำกัดที่ต้องสื่อสารผู้ใช้: encryption at rest ป้องกันไฟล์/เครื่องถูกอ่าน
  ขณะล็อก แต่ป้องกัน XSS ขณะ vault ปลดล็อกไม่ได้ทั้งหมด สคริปต์ที่รันใน
  origin เดียวกันอ่านกุญแจในหน่วยความจำหรือสั่งใช้ vault ได้ จึงต้องคง CSP,
  ไม่โหลดสคริปต์ภายนอกโดยไม่จำเป็น และ auto-lock ระยะสั้น
- SYDEAR Account Token เป็น optional future integration เท่านั้น
  ไม่ใช่ dependency บังคับของ Stage 3 ระบบต้องทำงานครบโดยไม่มีบัญชี SYDEAR

## 6. Provider Security (สรุป ดู security-model.md)

SSRF/DNS rebinding/redirect/credential forwarding ข้าม origin เป็นภัยหลัก
ของ custom base URL โดยเฉพาะ self-host: ตรวจ URL, บังคับ TLS สำหรับ
remote, ไม่ส่ง credential ข้าม origin ผ่าน redirect, local provider
(เช่น localhost/LAN) เปิดได้เฉพาะตั้งค่าและอนุมัติชัดเจนแยกจาก remote
โดยไม่ลดมาตรฐาน remote รายละเอียดและเกณฑ์รับงานใน security-model.md
และ acceptance-criteria.md

## 7. Budget Reservation (สรุป ดู agent-spec.md)

ทุก dispatch ต้อง reserve งบก่อนส่ง ป้องกัน concurrent requests ใช้เกินเพดาน
reconcile กับ actual usage เมื่อจบ usage ไม่ทราบหรือเทิร์นขาดกลางทางห้ามคืน
reservation อัตโนมัติ strict budget ที่คำนวณเพดานค่าใช้จ่ายไม่ได้ให้ fail-closed
fallback/retry ทุกครั้งต้อง reserve ใหม่ ห้ามหลบ budget policy

## 8. Repository Closure — Dependency Map และ Merge Plan (รอมังคุดอนุมัติ)

ตรวจจาก GitHub API และ git เมื่อ 22 ธ.ค. 2026 ทุก PR เป็น Draft เปิดอยู่
ยังไม่ merge สักตัว โซ่ dependency เป็นเส้นเดียว:

| PR | Base | Head | CI บน head ล่าสุด |
|---|---|---|---|
| #2 Stage 1 | `feature/agent-v02` `486abe0` | `stage-1/foundation-validation` `b256f4b` | success |
| #3 Stage 2.1 | `stage-1/foundation-validation` `b256f4b` | `stage-2/storage-layer` `fb05582` | success (มี run เก่าค้าง in_progress 1 ตัว ไม่นับเป็นผล) |
| #4 Stage 2.2 | `stage-2/storage-layer` `fb05582` | `stage-2/persistent-sessions` `0ba2680` | success |
| #5 Stage 2.3 | `stage-2/persistent-sessions` `0ba2680` | `stage-2/long-term-memory` `666ce4e` | success |
| #6 Stage 2.4 | `stage-2/long-term-memory` `666ce4e` | `stage-2/data-integrity-reliability` `9c489f2` | success |
| #7 Stage 3.0 | `stage-2/data-integrity-reliability` `9c489f2` | `stage-3/architecture-and-planning` (commit ล่าสุดของ PR นี้) | ตรวจซ้ำหลัง push ทุกครั้ง |

`main` อยู่ที่ `e3b002f` และเป็น ancestor ของ `feature/agent-v02`
หมายเหตุ: PR #2 base เป็น `feature/agent-v02` ไม่ใช่ `main` แผน merge
ต้องตัดสินก่อนว่า `feature/agent-v02` (งาน v0.2 ของมังคุด) จะเข้า main
อย่างไร ห้ามข้ามขั้นนี้เงียบ ๆ

ยืนยัน fail-closed persistent migration เมื่อไม่มี Web Locks: โค้ด
`src/legacy-migration.js` ระบุและทำจริงว่า volatile storage (RAM fallback)
ไม่ journal ไม่ activate ไม่ลบต้นฉบับ (`status: "volatile"`) สำเนาค้าง
pending ใช้ไม่ได้ ส่วนเส้นทางไม่มี Web Locks ใช้ snapshot + journal checks
และ UI save/delete ยกเลิก journal attempt ที่ค้าง ป้องกัน resurrection
มี regression test `P1-06 concurrent migration without Web Locks` ใน
`test/final-review-fixes.test.js` และชุด final-verification ครอบ crash/
conflict ข้อจำกัดที่เหลือคือแก้ localStorage โดยตรงนอก UI ในหน้าต่างแคบ
ระหว่างตรวจครั้งสุดท้ายกับลบต้นฉบับยังไม่มี atomicity ข้ามแท็บ
(บันทึกใน docs/data-integrity.md แล้ว)

ลำดับ merge ที่เสนอ (ยังไม่ดำเนินการ รอมังคุดอนุมัติ Merge Plan):
1. ตัดสินเส้นทาง `feature/agent-v02` → `main` ก่อน (merge หรือ rebase stack)
2. Merge ตามลำดับ #2 → #3 → #4 → #5 → #6 ทีละตัว แต่ละตัวต้อง CI
   success บน head commit ล่าสุด ณ เวลา merge ห้ามอาศัยผลทดสอบ commit เก่า
   หาก base เปลี่ยนหลัง merge ตัวก่อน ให้ตรวจ diff/CI ใหม่ก่อนตัวถัดไป
3. PR #7 (เอกสาร Stage 3.0) merge หลัง #6 หรือ rebase บน main ใหม่
   แล้วตรวจ CI อีกครั้งก่อน merge
4. Stage 3.1 เริ่มหลัง merge plan ได้รับอนุมัติและ stack ปิดเรียบร้อย
