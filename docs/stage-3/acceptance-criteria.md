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

## Credential Vault
21. Browser vault ใช้ Web Crypto AES-256-GCM กุญแจจาก master password
    salt/nonce ถูกต้อง ไม่เก็บ master password/decrypted key ลง localStorage
22. Lock/Unlock/Auto-lock ทำงาน ล็อกแล้ว dispatch ที่ต้องใช้ credential
    ถูกปฏิเสธพร้อมข้อความไทย ไม่ fallback ไป plaintext
23. Credential แยกตาม provider+account ลบ/rotate รายรายการได้
    migration จาก plaintext ตรวจถอดเทียบสำเร็จก่อนลบต้นฉบับเท่านั้น
24. UI ระบุข้อจำกัด XSS ขณะปลดล็อกชัด SYDEAR Account Token ไม่ใช่
    dependency บังคับ ระบบครบโดยไม่มีบัญชี SYDEAR

## Provider Security
25. Custom base URL ผ่าน validation, remote บังคับ https + TLS validation
    ไม่มี insecure mode, URL ฝัง credential ถูกปฏิเสธ
26. Self-host SSRF guard ปฏิเสธ private/link-local/metadata IP
    DNS rebinding ถูกจับที่ IP เชื่อมจริงทุกครั้งรวม redirect
27. Redirect ข้าม origin ไม่พก credential เด็ดขาด credential ไม่ถูก
    forward ข้าม origin ทาง fallback/health/listModels
28. Local provider เปิดเฉพาะตั้งค่า+อนุมัติชัดเจน ไม่ลดมาตรฐาน remote
    CORS ปฏิเสธแสดงข้อจำกัดไทย ไม่แนะนำลดความปลอดภัยเบราว์เซอร์
29. Provider/tool output ที่มี prompt injection ไม่ขยาย permission
    ไม่เปลี่ยนปลายทาง ไม่เปิดเผย credential
30. Provider consent มีผลตั้งแต่ Stage 3.1 ปลายทางใหม่/เปลี่ยน origin
    ต้องยืนยันก่อน dispatch

## Agent Isolation / Permission (เพิ่มเติม)
31. Agent memory private โดยค่าเริ่มต้น shared เฉพาะ grant ชัดเจน
    legacy memory ไม่เปิดให้ agent ใหม่ อ่านอัตโนมัติ
32. Agent ID จาก UI ไม่ใช่ authorization ทุก storage access ตรวจ
    owner+agent scope ปลอม agentId ข้าม owner/agent อ่านไม่ได้
33. Read-only ถาวรได้ภายใต้ scope เพิกถอนได้ external side effects
    ยืนยันรายครั้ง unknown default deny ไม่เชื่อ MCP read-only declaration
34. เปลี่ยน descriptor/destination/arguments การอนุมัติเดิมหมดผล

## Budget Reservation
35. Concurrent requests รวมกันไม่เกินเพดานเพราะ reserve ก่อน dispatch
    แบบ atomic reconcile กับ actual usage ถูกต้อง
36. Usage unknown/interrupted ไม่คืน reservation อัตโนมัติ
    estimated กับ actual แยกแสดง strict คำนวณเพดานไม่ได้ fail-closed
37. Fallback/retry reserve ใหม่ทุกครั้ง หลบ budget policy ไม่ได้

## Live Model Testing / Repository
38. โมเดลจริง 9 ตัวทดสอบตามแผน test-matrix.md เฉพาะเมื่อเจ้าของอนุมัติ
    วงเงิน ประเมินค่าใช้จ่ายก่อน บันทึก latency/usage/error/capability
39. Merge PR #2–#7 ตาม Merge Plan ที่มังคุดอนุมัติ CI success บน head
    ล่าสุด ณ เวลา merge ทุกตัว ไม่ใช้ผล commit เก่า
