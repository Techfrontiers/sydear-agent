# Test Matrix — Stage 3 (ฉบับปรับปรุงโดยแพนด้า)

หลักการ: mock ทุกปลายทางภายนอก ไม่ใช้เครดิตจริงโดยไม่ได้รับอนุญาต
ทุกบั๊กมี regression test แสดง before/after, skipped ไม่นับ passed

| พื้นที่ | เคสหลัก | ชนิด |
|---|---|---|
| Provider adapter | stream ปกติ/ขาดกลาง, tool delta หลายชิ้น, error auth/quota/429/5xx/timeout/cancel | unit mock |
| Custom base URL | URL ถูก/ผิดรูป, https เท่านั้นสำหรับระยะไกล, path ต่อท้าย | unit |
| คีย์ | redaction ใน error/log, ไม่มี secret ใน repo (สแกน placeholder) | unit |
| Health/rate limit | auth vs quota vs 429 vs network, Retry-After, concurrent cap | unit mock |
| Fallback | คู่ที่อนุมัติ/ไม่อนุมัติ, ก่อน stream/หลัง stream, หลัง side effect, แจ้งผู้ใช้ | integration mock |
| Capability | toolCalling yes/no/unknown, reasoning effort, โมเดลหาย, ค่าเก่า localStorage | unit + browser |
| Agent profile | CRUD, ค่าเริ่มต้นจากระบบเดิม, profile ผิดรูป, เปลี่ยน provider กลาง session | unit + browser |
| Isolation | owner A/B, agent A/B, channel web/Telegram, memory scope | unit + browser multi-tab |
| Permission | default deny, ask, readonly, เปลี่ยนปลายทางหลังอนุมัติ, descriptor generation | unit + browser |
| Memory consent | ชุด Stage 2.4 ทั้งหมดซ้ำ + เปลี่ยนปลายทาง provider หลังยืนยัน | regression เดิม + ใหม่ |
| Usage/budget | usage ครบ/ขาด, เพดานวัน/เดือน, concurrent, ถึงเพดานปฏิเสธ | unit |
| Migration | รุ่น 2→3, รันซ้ำ, ข้อมูลรุ่นใหม่กว่า, กู้คืนจากสำเนา, export/import ไม่มี credential | unit + SQLite/IndexedDB |
| Telegram | persistence/replay เดิม + agent profile ต่อบอท | mock Telegram |
| Docker/CI | build, smoke, volume permission, env file ตัวอย่างใช้ได้จริง | CI |

## เกณฑ์ผ่านต่อช่วง

- `npm run check` และ `npm test` ผ่าน รายงาน passed/failed/skipped แยกชัด
- Real-browser tests เมื่อ environment รองรับ รวม multi-tab
- GitHub Actions รวม Docker ผ่านบน commit ล่าสุดของ PR นั้น
- เอกสาร implementation-status/testing-report/known-issues/handoff อัปเดต

| ComputeProvider `none` | status unavailable, exec/read/write/wake/pause = not_configured, screenshot null, ไม่เสนอเครื่องมือ compute, แชท/ความจำ/MCP ยังทำงาน | unit |
| ComputeProvider `instabox` (mock HTTP) | wake/status/exec/readFile/writeFile/screenshot/pause, auth ผิด, quota, timeout 180 วิ, ยกเลิกด้วย signal, output ถูกตัด, path หลุด workspace ถูกปฏิเสธ, คีย์ไม่รั่ว | unit mock |
| Compute approval | exec/write/wake/pause ขออนุมัติรายครั้ง, ปฏิเสธแล้วไม่มี request, status/read/screenshot อ่านอย่างเดียว | integration mock |
| Timeout | LLM เกิน 90 วิ ยกเลิกพร้อมข้อความไทย, tool/compute เกิน 180 วิ, ทั้งเทิร์นเกิน 10 นาที, Web และ Telegram ใช้ค่าเดียวกัน, ปุ่มหยุด | unit mock |
| Startup | เปิดแอปไม่ถาม master password | browser |
| Provider security | SSRF private/metadata IP, DNS rebinding, redirect ข้าม origin ไม่มี credential, base URL ฝัง credential, TLS ผิด, CORS ปฏิเสธ, local provider ไม่เปิดโดยปริยาย | unit mock + integration |
| Prompt injection | provider/tool output สั่งส่งคีย์/เปลี่ยนปลายทาง/ขยายสิทธิ์ ต้องไม่เกิด | integration mock |
| Agent isolation เพิ่ม | memory private ค่าเริ่มต้น, shared grant/เพิกถอน, legacy ไม่เปิด agent ใหม่, ปลอม agentId ข้าม owner | unit + browser |
| Permission เพิ่ม | read-only ถาวร+เพิกถอน, external รายครั้ง, unknown deny, MCP ประกาศ read-only ปลอม, เปลี่ยน arguments อนุมัติใหม่ | unit + browser |
| Budget reservation | concurrent reserve ไม่เกินเพดาน, reconcile ส่วนต่าง, unknown/interrupted ไม่คืน, strict คำนวณไม่ได้ fail-closed, fallback/retry reserve ใหม่ | unit + integration |
| Provider consent 3.1 | ปลายทางใหม่/เปลี่ยน origin ต้องยืนยันก่อน dispatch ปฏิเสธไม่มี request | integration mock |

## Live Model Testing Plan (โมเดลจริง 9 ตัว ยังไม่ดำเนินการ)

เงื่อนไข: **ห้ามใช้เครดิตจริงจนกว่าเจ้าของโปรเจกต์อนุมัติวงเงิน**
ประเมินค่าใช้จ่ายก่อนทดสอบและรายงานตัวเลขประเมินให้เจ้าของตัดสิน

วิธีต่อโมเดล (SYDEAR Gateway 9 ตัวเดิม): minimal prompt สั้นคงที่
จำกัด max tokens ต่ำ (เช่น 64) ปิด automatic retry ทดสอบ 2 นัดต่อตัว
คือ streaming 1 นัด และ tool calling 1 นัด (เครื่องมือจำลองปลอดภัย
ไม่มี side effect) บันทึก latency, usage ที่รายงาน, error kind,
capability ที่ยืนยันได้ (streaming/toolCalling/reasoning effort)
ลง model registry เป็น verified เฉพาะที่พิสูจน์จริง

ประเมินค่าใช้จ่าย: คำนวณจากราคา input/output ต่อโมเดลใน registry
คูณโทเคนสูงสุดที่เป็นไปได้ (prompt คงที่ + max tokens) รวม 18 นัด
บวกเผื่อความคลาดเคลื่อน รายงานเป็นยอดสูงสุดก่อนขออนุมัติ
หากราคาโมเดลใดไม่ทราบ ให้ระบุ unknown และขออนุมัติแยก
ห้ามเดาราคา หลังทดสอบเทียบ estimated กับ actual usage ทุกนัด
