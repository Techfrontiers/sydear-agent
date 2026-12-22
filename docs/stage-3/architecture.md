# Stage 3.0 — Architecture (ฉบับปรับปรุงโดยแพนด้า หลังรับช่วงต่อ)

สถานะ: เอกสารวางแผน ปรับตามทิศทางที่เจ้าของ (Sydear) ยืนยันเมื่อ 22 ธ.ค. 2026
ยังไม่เริ่มเขียนโค้ด Stage 3.1

## 0. การส่งมอบและการเปลี่ยนแปลงจากฉบับเดิม

- มีนาและมังคุดหยุดงานและส่งมอบรีโปให้ **แพนด้า** รับผิดชอบต่อ
- PR #1–#6 ถูก merge เข้า `main` แล้วตามลำดับ stack (#1 → #6) ด้วย merge commit
  `main` อยู่ที่ `4510c75` (Merge PR #6) เนื้อหาไฟล์ตรงกับปลาย PR #6 `9c489f2` ทุกไฟล์
  PR #7 เปลี่ยน base เป็น `main` แล้ว
- เจ้าของเลือก **LICENSE = AGPL-3.0** (ไฟล์ `/LICENSE`, `package.json` ระบุ `AGPL-3.0-only`)
- สิ่งที่ปรับใน Stage 3:
  1. **SYDEAR Gateway First** — `https://sydear.space/v1` เป็นค่าเริ่มต้น คีย์เดียว เครดิตเดียว
     custom OpenAI-compatible endpoint เป็นตัวเลือกขั้นสูงเท่านั้น
  2. เพิ่ม **`ComputeProvider` แบบถอดเสียบได้**: `none` (ค่าเริ่มต้น) / `instabox` / `local`
  3. ตัดความซับซ้อนที่มาก่อนเวลา: BYOK-first registry หลายเจ้า, vault หลายคีย์ที่บังคับ
     master password ทุกครั้งที่เปิด, native provider adapter, `memoryGrants` สำหรับหลาย agent,
     budget reservation แบบเต็มรูปแบบ (เลื่อนไปหลัง MVP)
  4. แก้ timeout ที่ขัดกัน (180 วิ ใน `src/gateway.js` กับ 90 วิ ใน `channels/telegram.js`)
     เป็นการแบ่งที่ชัดเจนข้อเดียว (หัวข้อ 6)
  5. แบ่ง Stage 3.1 ให้ส่ง MVP ที่ใช้งานได้จริงก่อน (Web + Telegram + SYDEAR Gateway +
     `ComputeProvider` พร้อม `none` และ `instabox`)

## 1. ระบบปัจจุบัน (audit ย่อ)

| ส่วน | ไฟล์ | ใช้ต่อ |
|---|---|---|
| Agent loop | `src/agent.js` | แกนกลาง เพดาน 8 รอบ/8 เครื่องมือ ไม่ commit เทิร์นที่ถูกขัดจังหวะ |
| Gateway client | `src/gateway.js` | SSE parser, error ไทย, tool-call delta; base `https://sydear.space/v1` hardcode, timeout 180 วิ |
| Telegram | `channels/telegram.js` | owner เดียว, offset/dedupe; ครอบทั้งเทิร์น agent ด้วย `AbortSignal.timeout(90000)` |
| Memory consent | `src/context.js`, `src/memory.js`, `src/legacy-migration.js` | คงสัญญา Stage 2.4 ทั้งหมด |
| Storage | `src/storage*.js` | owner-scoped, transaction, ปฏิเสธฟิลด์ลับ |
| Skills/MCP | `src/skills.js`, `src/mcp.js`, `src/tools.js` | approval ผูก descriptor, remote HTTPS MCP |

หลักการ: ไม่รื้อส่วนที่ผ่านการทดสอบ Stage 2.4 พฤติกรรมเดิมของผู้ใช้ต้องไม่เปลี่ยนโดยไม่ตั้งค่าเอง

## 2. สถาปัตยกรรมเป้าหมาย

```mermaid
flowchart TB
  subgraph Channels
    WEB[Web UI]
    TG[Telegram Bot]
  end
  subgraph App[Application Service]
    CONSENT[Memory Consent<br/>Stage 2.4]
    PERM[Tool Permission<br/>default deny ผลกระทบภายนอก]
    USAGE[Usage log]
  end
  CORE[Agent Core<br/>runTurn]
  LLM[LLM Provider<br/>ค่าเริ่มต้น SYDEAR Gateway<br/>https://sydear.space/v1]
  CUSTOM[Custom OpenAI-compatible<br/>ตัวเลือกขั้นสูง]
  CP{{ComputeProvider}}
  NONE[none<br/>ค่าเริ่มต้น ต้นทุนเครื่อง 0]
  IB[instabox<br/>api.instabox.sh]
  LOCAL[local<br/>เครื่องผู้ใช้ / Docker / BYOC]
  TOOLS[Skills / MCP]
  STORE[(Storage<br/>IndexedDB / SQLite)]

  WEB --> App
  TG --> App
  App --> CORE
  CORE --> LLM
  CORE -. override เมื่อผู้ใช้ตั้งเอง .-> CUSTOM
  CORE --> TOOLS
  CORE --> CP
  CP --> NONE
  CP --> IB
  CP --> LOCAL
  App --> STORE
```

- **LLM**: SYDEAR Gateway เป็นค่าเริ่มต้นเสมอ ผู้ใช้ใส่คีย์ SYDEAR คีย์เดียว
  custom endpoint เปิดได้จากหน้า "ขั้นสูง" เท่านั้น และต้องยืนยันปลายทางก่อนใช้ครั้งแรก
- **Compute**: แยกจาก LLM โดยสิ้นเชิง ค่าเริ่มต้น `none` แชท + ความจำ + สกิล/MCP ใช้ได้โดยไม่มีเครื่อง

## 3. SYDEAR Gateway First

- ผู้ใช้ไทยเริ่มใช้ได้ด้วย: เปิดเว็บ → ใส่คีย์ SYDEAR Gateway → เลือกโมเดล → คุย
- ค่าเริ่มต้นในโค้ด: `provider = "sydear"`, `baseUrl = "https://sydear.space/v1"`, โมเดลเดิม 9 ตัว
- ไม่มีหน้าเลือกผู้ให้บริการหลายเจ้า, ไม่มี fallback ข้ามผู้ให้บริการใน MVP
- Custom OpenAI-compatible endpoint (ขั้นสูง): เก็บ `baseUrl` + คีย์ของปลายทางนั้น
  ใช้กฎความปลอดภัยเดิมของ custom base URL (https สำหรับ remote, ไม่ส่งคีย์ข้าม origin,
  ยืนยันปลายทางก่อน dispatch) — ดู security-model.md

## 4. ComputeProvider (แบบถอดเสียบได้)

ดูสัญญาเต็มใน `compute-provider-spec.md` สรุป:

```text
interface ComputeProvider {
  id: "none" | "instabox" | "local" | string
  status(): Promise<ComputeStatus>          // stopped | starting | running | paused | unavailable
  wake(): Promise<ComputeStatus>            // ปลุก/สร้างเครื่องเมื่อจำเป็น
  exec(command, { cwd?, timeoutMs?, signal? }): Promise<ExecResult>
  readFile(path): Promise<Uint8Array>
  writeFile(path, data): Promise<void>
  screenshot(): Promise<Uint8Array | null>  // null ถ้าไม่มี desktop
  pause(): Promise<ComputeStatus>
}
```

| Provider | ความหมาย | ค่าใช้จ่ายฝั่ง Sydear |
|---|---|---|
| `none` | ไม่มีเครื่อง: แชท + ความจำ + สกิล/MCP | 0 |
| `instabox` | InstaBox Firecracker microVM (Linux + Desktop/Chromium) ผ่าน `https://api.instabox.sh` ผู้ใช้สมัคร free tier ของ InstaBox เองตามคู่มือภาษาไทย และใส่ `INSTABOX_API_KEY` ของตัวเอง | 0 |
| `local` | เครื่องของผู้ใช้ / Docker / BYOC | 0 |

เพิ่มผู้ให้บริการเครื่องรายอื่นภายหลังได้โดย implement interface เดียวกัน ไม่ต้องแก้ Core
เครื่องมือ compute ทุกตัวถือเป็นผลกระทบภายนอก: ต้องขออนุมัติผู้ใช้ก่อนรันคำสั่ง/เขียนไฟล์

## 5. Credential & Secret Hygiene (ใช้งานได้จริง ไม่กวนผู้ใช้)

- ไม่มี secret ใน git: `.env` อยู่นอก repo, `.env.example` มีแต่ placeholder
- Self-host/Telegram: อ่านคีย์จาก environment หรือไฟล์ env สิทธิ์ `600`
- Web: เก็บคีย์ใน IndexedDB/localStorage ของเบราว์เซอร์ตามเดิม **ไม่บังคับถาม master password
  ทุกครั้งที่เปิด** การเข้ารหัสด้วยรหัสผ่านเป็นตัวเลือก (opt-in) สำหรับเครื่องที่ใช้ร่วมกัน
- คีย์เครื่อง (`INSTABOX_API_KEY`) แยกจากคีย์ SYDEAR Gateway และไม่ถูกส่งเข้า prompt/เครื่องที่รัน
- คีย์ไม่ปรากฏใน log, error, export; storage เดิมปฏิเสธฟิลด์ลับอยู่แล้ว

## 6. Timeout (แก้ความขัดแย้ง 180 วิ vs 90 วิ)

เดิม: `src/gateway.js` ใช้ 180 วินาทีต่อคำขอ LLM ส่วน `channels/telegram.js` ครอบทั้งเทิร์น
agent ด้วย 90 วินาที ทำให้ Telegram ตัดงานก่อน gateway เอง

ข้อกำหนดใหม่ (ใช้ค่าเดียวกันทั้ง Web และ Telegram):

| ขอบเขต | ค่าเริ่มต้น | ปรับได้ด้วย |
|---|---|---|
| คำขอ LLM หนึ่งครั้ง (ต่อ request) | **90 วินาที** | `SYDEAR_LLM_TIMEOUT_MS` |
| ขั้นตอนเครื่องมือ/compute หนึ่งขั้น (`exec` ฯลฯ) | **180 วินาที** สูงสุด | `SYDEAR_TOOL_TIMEOUT_MS` |
| ทั้งเทิร์น (ทุกรอบรวมกัน) | 10 นาที | `SYDEAR_TURN_TIMEOUT_MS` |

- ปุ่มหยุดของผู้ใช้ยกเลิกได้ทันทีทุกกรณี timeout ไม่แทนที่การยกเลิกของผู้ใช้
- งาน compute ที่เกินเวลาให้ยกเลิกคำสั่งบนเครื่องถ้า provider รองรับ และรายงานสถานะจริง
- จะปรับโค้ดให้ตรงข้อกำหนดนี้ใน Stage 3.1 (PR นี้เป็นเอกสาร)

## 7. ขอบเขต Stage 3

ทำ: MVP ที่ใช้งานได้จริง (Web + Telegram + SYDEAR Gateway + ComputeProvider `none`/`instabox`),
จากนั้นค่อยเพิ่ม `local`, custom endpoint ขั้นสูง, usage/budget, agent profile
ไม่ทำ: production deploy โดยไม่มีคำสั่งแยก, เปลี่ยน API contract เดิมโดยพลการ,
ใช้เครดิตจริงทดสอบก่อนเจ้าของอนุมัติวงเงิน

## 8. สถานะ Repository

| PR | สถานะ |
|---|---|
| #1–#6 | merged เข้า `main` แล้ว (merge commit ตามลำดับ) |
| #7 | เปิดอยู่, base = `main`, เอกสาร Stage 3 ฉบับปรับปรุงนี้ |

branch `docs/independent-core-roadmap` เป็นร่างแผนอิสระที่แยกจาก stack ไม่ได้ merge
