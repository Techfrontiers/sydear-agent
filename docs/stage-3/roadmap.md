# Roadmap — Stage 3.1 ถึง 3.6

ทุกช่วง: branch แยก, Draft PR ต่อกันตาม dependency, mock เป็นหลัก
ไม่ใช้เครดิตจริงโดยไม่ได้รับอนุญาต, ไม่ merge เข้า main เอง,
เอกสารและเทสต์อัปเดตทุกช่วง rollback ทั่วไปคือปิดฟีเจอร์ด้วยค่าเริ่มต้น
เดิมและกลับ branch ก่อนหน้า โดยข้อมูล migration ต้องอ่านย้อนได้หรือมีสำเนากู้คืน

## 3.1 Provider Registry & Adapter
- Scope: adapter interface, OpenAI-compatible adapter จาก gateway.js เดิม,
  provider registry, custom base URL, หลาย credentialRef, health check,
  rate limit ขั้นพื้นฐาน, SYDEAR เป็น provider ค่าเริ่มต้น
- Dependencies: Stage 2.4 ปลาย PR #6
- Acceptance: พฤติกรรมเดิมไม่เปลี่ยนเมื่อใช้ค่าเริ่มต้น; เพิ่ม provider
  จำลองตัวที่สองได้โดยไม่แก้ Core; คีย์ไม่ปรากฏใน log/error/export
- Tests: mock provider สองเจ้า, stream/tool/error mapping, health
  auth/quota/rate-limit แยกกัน, base URL ผิดรูป
- Rollback: ค่าเริ่มต้นชี้ SYDEAR เดิม ปิด registry UI กลับทางเดิมได้

## 3.2 Model Registry & Capabilities
- Scope: capability registry, โมเดล 9 ตัวเดิมครบ, UI เตือน tool calling
  unknown/no, reasoning effort ต่อโมเดล
- Dependencies: 3.1
- Acceptance: โมเดลไม่รองรับเครื่องมือจะไม่ถูกเสนอเครื่องมือ;
  เลือกโมเดลเดิมที่เก็บไว้ยังทำงาน
- Tests: capability gating, โมเดลหายจาก registry, ค่าเก่าใน localStorage
- Rollback: กลับไปรายการโมเดลคงที่เดิม

## 3.3 Agent Profiles & Configuration
- Scope: agent CRUD, profile ค่าเริ่มต้นจากค่าปัจจุบัน, ผูก session/memory
  scope/skill/MCP ต่อ agent, migration รุ่น 3
- Dependencies: 3.1, 3.2
- Acceptance: อัปเกรดแล้วผู้ใช้เดิมคุยต่อได้ทันที; agent A/B ข้อมูลไม่ปน;
  ลบ agent ถามยืนยันและแยกผลต่อ session/memory ชัดเจน
- Tests: migration idempotent + กู้คืน, isolation A/B, profile ผิดรูป
- Rollback: สำเนาข้อมูลก่อน migration + branch เดิม

## 3.4 Permissions & Isolation
- Scope: permission policy default deny, อนุมัติผูก descriptor,
  fallback อนุมัติรายคู่, consent ผูกปลายทาง
- Dependencies: 3.3
- Acceptance: เครื่องมือผลกระทบภายนอกไม่ทำงานโดยไม่อนุมัติ;
  fallback ไม่เปลี่ยนปลายทางเงียบ; ปฏิเสธแล้วไม่มี request
- Tests: deny/ask/readonly, เปลี่ยนปลายทางหลังอนุมัติ, fallback ก่อน/หลัง stream
- Rollback: นโยบายเข้มสุด (ask ทุกเครื่องมือ) เป็นค่าเริ่มต้นปลอดภัย

## 3.5 Usage & Budget Management
- Scope: usage record ต่อเทิร์น, budget ต่อ agent/owner, แสดงผล UI,
  rate limit ต่อ provider/credential
- Dependencies: 3.1, 3.3
- Acceptance: ถึงเพดานแล้วปฏิเสธพร้อมเหตุผลไทย; usage ไม่ทราบไม่เดาตัวเลข;
  ไม่สลับ provider เองเพื่อเลี่ยงเพดาน
- Tests: usage ครบ/ขาด/ผิดรูป, เพดานวัน/เดือน, concurrent turns
- Rollback: ปิด budget enforcement เหลือบันทึก usage อย่างเดียว

## 3.6 Integration & Regression Testing
- Scope: ชุดทดสอบรวมทุกช่วง, browser multi-tab, Telegram, Docker/CI,
  เอกสาร handoff ให้มังคุดตรวจ
- Dependencies: 3.1–3.5
- Acceptance: เทสต์เดิม Stage 1–2.4 ผ่านครบไม่ลดจำนวน, skipped ไม่นับ passed,
  acceptance criteria ทุกข้อมีหลักฐาน
- Tests: ดู test-matrix.md
- Rollback: ไม่ merge จนกว่ามังคุดอนุมัติ แต่ละ PR ถอยแยกได้
