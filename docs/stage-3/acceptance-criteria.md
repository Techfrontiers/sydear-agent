# Acceptance Criteria — Stage 3

## ความเข้ากันได้เดิม
1. ผู้ใช้เดิมอัปเกรดแล้วคุยต่อได้ด้วย SYDEAR Gateway โมเดลเดิม 9 ตัว
   สกิล/MCP/ความจำ/session เดิม โดยไม่ตั้งค่าใหม่
2. เทสต์ Stage 1–2.4 ผ่านครบ ไม่ลดจำนวน ไม่ปิดเทสต์เพื่อให้ผ่าน
3. API contract ของ `runTurn` และรูปข้อความ/tool call เดิมไม่เปลี่ยน
   โดยไม่มีเหตุผลและเอกสารรองรับ

## Provider / Model
4. เพิ่ม OpenAI-compatible provider ด้วย custom base URL ได้โดยไม่แก้ Core
5. หลาย credential ต่อ provider เลือกตามนโยบายผู้ใช้ ไม่สุ่มข้ามบัญชี
6. Health check แยก auth/quota ออกจาก rate-limit/network ผลชั่วคราว
   ไม่ปิด provider ถาวรอัตโนมัติ
7. โมเดล toolCalling=no ไม่ได้รับเครื่องมือ, unknown มีคำเตือนชัด
8. Fallback เกิดเฉพาะคู่ปลายทางที่อนุมัติล่วงหน้า ก่อน stream/side effect
   และแจ้งผู้ใช้ทุกครั้ง

## Agent / Isolation / Permission
9. Agent A อ่าน session/memory/usage ของ Agent B ไม่ได้ทุกช่องทาง
10. เครื่องมือผลกระทบภายนอก default deny อนุมัติผูก descriptor+อาร์กิวเมนต์
11. เปลี่ยนปลายทางเครื่องมือ/provider หลังอนุมัติ การอนุมัติเดิมหมดผล
12. ลบ agent/session/memory แยกผลกันและอธิบายผู้ใช้ก่อนยืนยัน

## Memory Consent (คงจาก Stage 2.4)
13. Deleted/disabled/pending memory ไม่เข้า context
14. Hidden preview ไม่ใช่ consent ปฏิเสธแล้วไม่มี provider request
15. Approval ผูกเนื้อหา+ปลายทางที่จะส่งจริง เปลี่ยนแล้วต้องยืนยันใหม่

## Credential / Budget
16. API key ไม่ปรากฏใน log, prompt, export, error หรือระเบียน config
17. ถึง budget เพดานแล้วปฏิเสธเทิร์นใหม่พร้อมเหตุผลไทย ไม่สลับปลายทางเอง
18. Usage ที่ provider ไม่รายงานแสดง unknown ไม่เดาตัวเลขตัดงบ

## เอกสาร / การส่งมอบ
19. ทุกช่วง 3.1–3.6 มี scope, dependencies, acceptance, tests, rollback
20. ไม่มี LICENSE จนกว่าเจ้าของอนุมัติ ไม่ deploy production ใน Stage 3
    โดยไม่มีคำสั่งแยก
