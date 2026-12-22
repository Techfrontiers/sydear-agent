# ComputeProvider Specification

Compute (เครื่องที่ Agent ใช้ทำงาน) แยกจาก LLM โดยสิ้นเชิง ค่าเริ่มต้นคือไม่มีเครื่อง

## Interface

```ts
type ComputeState = "stopped" | "starting" | "running" | "paused" | "unavailable";

interface ComputeStatus {
  provider: string;          // "none" | "instabox" | "local" | ...
  state: ComputeState;
  hasDesktop: boolean;       // รองรับ screenshot/desktop หรือไม่
  detail?: string;           // ข้อความไทยสำหรับผู้ใช้ ห้ามมีคีย์
}

interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;        // output ถูกตัดตามเพดานขนาด
}

interface ComputeProvider {
  readonly id: string;
  status(): Promise<ComputeStatus>;
  wake(): Promise<ComputeStatus>;
  exec(command: string, opts?: { cwd?: string; timeoutMs?: number; signal?: AbortSignal }): Promise<ExecResult>;
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, data: Uint8Array | string): Promise<void>;
  screenshot(): Promise<Uint8Array | null>;
  pause(): Promise<ComputeStatus>;
}
```

กติกากลาง:
- `exec` ใช้ timeout ต่อขั้นไม่เกิน 180 วินาที (ดู architecture.md หัวข้อ 6) และยกเลิกได้ด้วย `signal`
- error จำแนกเป็น `not_configured | auth | quota | timeout | network | unavailable | unsupported`
  พร้อมข้อความไทย ห้ามแนบคีย์
- ทุกคำสั่งที่เปลี่ยนสถานะเครื่องหรือข้อมูล (`wake`, `exec`, `writeFile`, `pause`) ผ่าน
  permission policy: ผลกระทบภายนอกต้องอนุมัติรายครั้ง `status`, `readFile`, `screenshot` เป็นอ่านอย่างเดียว
- path ของไฟล์ต้องอยู่ใน workspace ของเครื่องนั้น ปฏิเสธ path ที่หลุดออกนอก workspace

## Providers

### `none` (ค่าเริ่มต้น)
- `status()` → `unavailable` พร้อมข้อความ "ยังไม่ได้เชื่อมต่อเครื่อง"
- `wake/exec/readFile/writeFile/pause` → error `not_configured`; `screenshot()` → `null`
- Agent ไม่เสนอเครื่องมือ compute ให้โมเดลเมื่อเป็น `none`
- แชท + ความจำ + สกิล/MCP ทำงานครบ ต้นทุนเครื่อง 0

### `instabox` (Stage 3.1)
- InstaBox Firecracker microVM: Linux + Desktop/Chromium ผ่าน `https://api.instabox.sh`
- ผู้ใช้สมัคร free tier ของ InstaBox เองตามคู่มือภาษาไทย (`docs/setup-instabox-th.md` จะเขียนใน 3.1)
  แล้วใส่ `INSTABOX_API_KEY` ของตัวเอง → Sydear ไม่แบกค่าเครื่อง
- map: status/wake/exec/readFile/writeFile/screenshot/pause → API ของ InstaBox
  (ต้องตรวจ endpoint จริงจากเอกสาร InstaBox ตอนเริ่ม 3.1 ห้ามเดา)
- ทดสอบด้วย mock HTTP ทั้งหมด ไม่เรียก InstaBox จริงใน CI
- พักเครื่องอัตโนมัติเมื่อว่างตามค่าที่ตั้ง เพื่อไม่ให้ free tier ของผู้ใช้หมดโดยไม่จำเป็น

### `local` (หลัง MVP)
- เครื่องของผู้ใช้ / Docker / BYOC ตาม `docs/BYOC.md`
- รันผ่านตัวรันที่ผู้ใช้ควบคุม ไม่เปิด Docker socket ให้ Agent

### ผู้ให้บริการอื่น
- เพิ่มได้โดย implement `ComputeProvider` และลงทะเบียนใน registry เล็ก ๆ
  `{ id, create(config) }` โดยไม่แก้ Agent Core

## Config

```text
SYDEAR_COMPUTE_PROVIDER=none        # none | instabox | local
INSTABOX_API_KEY=                   # ของผู้ใช้เอง เก็บนอก repo
```
