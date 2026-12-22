# Test Matrix — Stage 3

หลักการ: mock ทุกปลายทางภายนอก ไม่ใช้เครดิตจริงโดยไม่ได้รับอนุญาต
ทุกบั๊กมี regression test แสดง before/after, skipped ไม่นับ passed

| พื้นที่ | เคสหลัก | ชนิด |
|---|---|---|
| Provider adapter | stream ปกติ/ขาดกลาง, tool delta หลายชิ้น, error auth/quota/429/5xx/timeout/cancel | unit mock |
| Custom base URL | URL ถูก/ผิดรูป, https เท่านั้นสำหรับระยะไกล, path ต่อท้าย | unit |
| หลาย credential | เลือกตามลำดับ, ตัวแรก auth พังไม่สลับเงียบ, redaction ใน error/log | unit |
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
