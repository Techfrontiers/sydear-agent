# ปัญหาที่รู้ / Known Issues

## แก้แล้วใน Stage 1

1. ไม่มี `package.json` ทำให้ไฟล์ ESM พึ่งการเดาชนิดไฟล์ของ Node
   และ Docker ไม่ได้ประกาศชนิดโมดูล — เพิ่ม `package.json` และคัดลอกเข้า image
2. Gateway ไม่มี timeout หากเซิร์ฟเวอร์ค้าง หน้าเว็บจะรอตลอดไป
   — เพิ่ม timeout ค่าเริ่มต้น 180 วินาที แยกจากปุ่มหยุดของผู้ใช้
3. SSE ที่เสียรูปโยน `SyntaxError` ภาษาอังกฤษดิบ — เปลี่ยนเป็นข้อความไทย
4. อาร์กิวเมนต์เครื่องมือที่ JSON เสียโยน error ดิบ — เปลี่ยนเป็นข้อความไทย
5. ผลลัพธ์เครื่องมือที่ไม่ใช่ข้อความทำให้ agent loop พัง — แปลงเป็นข้อความก่อนตัด
6. MCP ส่งรายการเครื่องมือผิดรูปแล้วพังแบบไม่มีคำอธิบาย — ตรวจรูปก่อนใช้
7. Skill definition ผิดรูปอาจทำให้หน้าเว็บพัง — กรองเฉพาะสกิลที่รูปถูกต้อง
8. โมเดลที่เก็บไว้ในเบราว์เซอร์ไม่อยู่ในรายการ 9 ตัวทำให้ช่องเลือกโมเดลว่าง
   — กลับไปใช้ค่าเริ่มต้น
9. ตัวเลข token ที่ไม่มีค่าจริงแสดงเป็น `undefined tokens` — แสดงเฉพาะเมื่อมีค่าจริง
10. ขออนุมัติเครื่องมือ MCP ที่เพิ่งถูกลบทำให้พัง — ใช้ชื่อปลายทางสำรองแทน

## แก้แล้วใน Stage 1.1

- [P1] หน้าต่างอนุมัติ MCP เดาปลายทางจากชื่อเครื่องมือ (`demo_` แยกชื่อผิดเป็น `demo`)
  — ผูก descriptor (เซิร์ฟเวอร์ ปลายทาง connection generation) กับ Tool Registry
  โดยตรง ไม่แยกชื่อด้วย string split อีก หากปิด/ลบ/เปลี่ยนปลายทางหลังยืนยัน
  การอนุมัติเดิมใช้ไม่ได้และเครื่องมือไม่ถูกเรียก มี regression test ชื่อ `demo`/`demo_`
- [P2] Docker smoke ใน CI ใช้ `set +e` แล้ว grep เป็นคำสั่งสุดท้าย ทำให้ exit code 0
  ผ่านได้ — แยก `scripts/check-docker-smoke.sh` ตรวจทั้ง exit code และข้อความ
  มีเทสต์กรณีผ่านและไม่ผ่าน
- [P2] `npm run serve:web` เดิมเสิร์ฟทั้งโฟลเดอร์ repo — เปลี่ยนเป็น
  `scripts/serve-web.mjs` แบบ allowlist เฉพาะไฟล์เว็บ มีเทสต์ไฟล์ภายในต้องได้ 404

## ยังค้างอยู่

- LICENSE เป็น AGPL-3.0-only ตามที่เจ้าของเลือกแล้ว
- Docker build/container ยืนยันจาก CI แล้ว แต่ยังไม่ smoke test
  ด้วย config จริงบน VPS แยกต่างหาก
- โมเดลแต่ละตัวยังไม่ยืนยัน tool calling กับ gateway จริง
- คีย์ใน localStorage และความจำใน IndexedDB ไม่เข้ารหัส ใช้เครื่องส่วนตัวเท่านั้น
- ประวัติถาวรเป็น opt-in: เว็บปิดเป็นค่าเริ่มต้น Telegram ต้องตั้ง SYDEAR_PERSIST_HISTORY=1
- MCP: ไม่มี stdio, OAuth, reconnect อัตโนมัติ และต้องเปิด CORS ฝั่ง server
- Telegram: process เดียวต่อ token; คำตอบที่ส่งไม่สำเร็จจะไม่ถูกส่งซ้ำอัตโนมัติ (กัน side effect ซ้ำเมื่อยืนยันผลไม่ได้) ผู้ใช้ถามใหม่ได้
- ComputeProvider `local` ยังไม่ทำใน 3.1; `instabox` บนเว็บอาจติด CORS ของ api.instabox.sh ให้ใช้ Telegram/self-host
- BYOC/`local` ยังไม่ครบตาม docs/BYOC.md
- PWA มี manifest แต่ยังไม่มี service worker และไอคอน

## แก้แล้วใน Stage 2.4

- Transaction rollback ลบข้อมูลที่ผู้ใช้อื่น commit แล้ว (memory/SQLite)
- Migration บน RAM fallback ลบต้นฉบับแล้วข้อมูลหายเมื่อ reload
- Memory preview ไม่ตรง gateway request และ scope ไม่ถูกบังคับใช้
- Concurrent appendTurn seq ซ้ำ turnCount ผิด duplicate ไม่ idempotent
- Telegram restart ขอ offset 0 ทั้งที่บันทึก offset ไว้แล้ว
- Docker SQLite เขียน `/app` ไม่ได้เมื่อ non-root — ย้ายไป volume `/data`

## แก้แล้วใน Stage 2.4 Review Fixes

- Migration ความจำเดิมข้ามแท็บลบข้อมูลที่แท็บอื่นเพิ่งแก้ทิ้ง
- Telegram initialization พลาดแล้ว poll จาก offset 0 ประวัติหาย
  และ mark done ทั้งที่บันทึกไม่สำเร็จ
- Preview ความจำไม่ sync ข้ามแท็บ ส่งความจำที่ผู้ใช้ยังไม่เห็นโดยอัตโนมัติ

## แก้แล้วใน Stage 2.4 Final Review Fixes

- สำเนา migration ที่ต้นฉบับถูกลบระหว่างย้ายยังเปิดใช้และถูกแนบไปกับ
  gateway request (deleted memory resurrection) — pending journal +
  finalize/abandon ตาม attempt
- Preview ที่ซ่อนอยู่ถูกอัปเดตเบื้องหลังแล้วนับว่าผู้ใช้เห็น/อนุมัติแล้ว
  — แยก latest ออกจาก reviewed state
- กดยืนยันหลังความจำเปลี่ยนระหว่างกล่องยืนยันเปิดอยู่ แล้วส่ง snapshot
  เก่าที่มีข้อมูลถูกลบ/ปิดไปแล้ว — revision-bound approval + revalidate

## แก้แล้วใน Stage 2.4 Final Verification

- สำเนา migration เปิดใช้ก่อนตรวจต้นฉบับครั้งสุดท้าย อีกแท็บส่งออกได้
  ก่อนตรวจเสร็จ — activation หลัง journal + ลบต้นฉบับเท่านั้น
- Query/scope เปลี่ยนเลือกความจำที่ยังไม่ตรวจโดยอาศัย approval เดิม
- Approval ผูกกับ hash 32-bit ที่ชนกันได้ และ snapshot หลัง revalidation
  เปลี่ยนก่อน gateway request — exact content + dispatch-boundary check

## ความเสี่ยงที่เหลือ (Final Verification)

- เบราว์เซอร์ไม่มี Web Locks: save/delete ผ่าน UI ยกเลิก journal ที่กำลัง
  ย้ายได้ แต่การแก้ localStorage โดยตรงนอก UI ในหน้าต่างแคบระหว่าง
  ตรวจต้นฉบับครั้งสุดท้ายกับลบต้นฉบับยังไม่มี atomicity ข้ามแท็บ
- การลบความจำหลัง request ออกจากเครื่องแล้วเรียกคืนไม่ได้ ระบบตรวจ
  เนื้อหาที่ dispatch boundary เป็นจุดสุดท้ายก่อนส่งเท่านั้น
