# Data Integrity & Reliability

อัปเดต Stage 2.4 แก้ปัญหา 5 จุดจากรีวิว PR #3–#5

## หลักการ

1. ข้อมูลผู้ใช้ต้องไม่หายเงียบ การดำเนินการที่ล้มเหลวต้องไม่ทำลาย
   ข้อมูลที่ commit แล้วของผู้อื่น
2. ไม่เคลมว่าบันทึกถาวรเมื่อที่เก็บเป็น RAM ชั่วคราว
3. สิ่งที่ผู้ใช้เห็นในตัวอย่างคือสิ่งที่จะส่งจริง
4. งานที่มีผลกระทบภายนอกและยืนยันผลไม่ได้ ไม่ทำซ้ำอัตโนมัติ

## Memory Lifecycle

- บันทึกเฉพาะเมื่อผู้ใช้ยืนยัน ไม่มี autonomous writing
- Scope บังคับใช้จริงตอนเลือกบริบท ความจำ `work` ไม่เข้า context
  `personal` และกลับกัน
- Preview และ gateway request สร้างจาก `src/context.js`
  `buildContext()` ตัวเดียวกัน query เดียวกัน ความจำเดิม (legacy)
  แสดงใน preview และแนบจริงตรงกัน ไม่ซ้ำกับรายการที่ย้ายแล้ว
- การ render preview มีลำดับกำกับ ผล async เก่าเขียนทับผลใหม่ไม่ได้
- Migration: ทุกบรรทัดลง transaction เดียว ID กำหนดตายตัวจาก
  owner+ลำดับ+เนื้อหา retry ไม่เกิดซ้ำ ล้มเหลวกลางทาง rollback ทั้งก้อน
  ตรวจข้อมูลปลายทางซ้ำก่อนคืนผล และลบต้นฉบับเฉพาะเมื่อ
  `verified && persistent` เท่านั้น RAM fallback เก็บต้นฉบับไว้พร้อมคำเตือนไทย

## Session Integrity

append/remove/rename เป็น transaction เดียว seq ไม่ซ้ำ turnCount ตรง
duplicate turn ID พร้อมกันได้ผล duplicate หนึ่งรายเสมอ
ประวัติถาวรยัง opt-in ทั้งเว็บและ Telegram

## Telegram Replay Policy

- โหลด offset/ประวัติ/session ก่อน `getUpdates` ครั้งแรกเสมอ
  restart ไม่ขอจาก offset 0
- Claim update ก่อน side effect ทุกชนิด สถานะ `processing → done`
  เก็บใน `meta` แยกจาก session `/reset` ไม่ทำให้ update เก่าประมวลผลซ้ำ
- Offset เลื่อนหลังจัดการ update เสร็จเท่านั้น ไม่เลื่อนก่อนประมวลผล
- Crash หรือส่งไม่สำเร็จระหว่างทาง claim ค้าง `processing`
  เมื่อ Telegram ส่งซ้ำ ระบบข้ามโดยไม่เรียกโมเดลหรือส่งซ้ำอัตโนมัติ
  เพราะยืนยันผลครั้งก่อนไม่ได้ แล้ว offset จึงเลื่อนผ่าน
- ประวัติหลัง restart ถูกตัดเพดานบริบทเท่าตอนทำงานปกติ (40 ข้อความ)
- ข้อแลกเปลี่ยน: คำตอบที่ส่งไม่สำเร็จจะไม่ถูกส่งซ้ำอัตโนมัติ
  ผู้ใช้ถามใหม่ได้ ดีกว่าเสี่ยงตอบซ้ำหรือเรียกเครื่องมือซ้ำ

## Recovery

SQLite WAL + `synchronous=FULL` ปิดแล้วเปิดข้อมูลอยู่ครบ
IndexedDB transaction ข้ามแท็บ serialize กันเอง
Migration schema ล้มเหลว rollback ไม่ครึ่งทาง

## Stage 2.4 Review Fixes (P1-04, P1-05, P2-03)

- **Cross-tab legacy migration:** อ่าน → ย้าย → ตรวจปลายทาง → ลบต้นฉบับ
  ทั้งชุดอยู่ใต้ Web Locks ข้ามแท็บ (`sydear-agent.legacy-memory`)
  การบันทึกความจำเดิมใน UI ใช้ล็อกเดียวกัน และก่อนลบมีการอ่านต้นฉบับ
  ซ้ำเทียบ snapshot หากแท็บอื่นแก้หรือลบระหว่างทาง จะเก็บต้นฉบับไว้
  แจ้ง conflict ภาษาไทย ไม่ลบข้อมูลใหม่ทิ้ง retry ไม่เกิดซ้ำ
  ความจำที่ผู้ใช้แก้แล้วไม่ถูกเขียนทับ (conflict เก็บต้นฉบับไว้)
- **Telegram initialization:** โหลด session/history/offset ลง temp state
  และ commit เมื่อสำเร็จครบเท่านั้น `loaded` ตั้งหลังสุด การโหลดพลาด
  ทำให้ poll รอบนั้นล้มเหลวโดยไม่เรียก `getUpdates` รอบถัดไป retry
  โหลดใหม่ทั้งหมด concurrent poll ใช้ initialization เดียวกัน
  ประวัติถูกบันทึกก่อนส่งคำตอบ บันทึกพลาด = ไม่ส่ง ไม่ mark done
  offset ไม่เลื่อน และประวัติใน RAM ถูก rollback ให้ตรงฐานข้อมูล
  offset ใน RAM เลื่อนหลังเขียนลงฐานข้อมูลสำเร็จเท่านั้น
- **Cross-tab memory preview:** การแก้ความจำประกาศผ่าน BroadcastChannel
  ความจำเดิม sync ผ่าน storage event ทุก build มี `stateRevision`
  (สถานะความจำทั้งหมด) และ `sentRevision` (ชุดที่จะส่งจริง)
  ก่อนส่งหากสถานะเปลี่ยนและชุดที่จะส่งไม่ใช่ชุดที่ preview แสดงไว้
  ระบบรีเฟรช preview และขอการยืนยันก่อนเสมอ ความจำที่ลบหรือปิด
  จากแท็บอื่นไม่ถูกส่งกลับไป

## Stage 2.4 Final Review Fixes (P1-06, P1-07, P1-08)

- **Pending migration journal (P1-06):** สำเนาความจำเดิมที่ย้ายถูกเขียนเป็น
  `migrationState: "pending"` ก่อน ยังไม่ถือเป็นความจำ: ไม่แสดงในรายการ
  ไม่เข้า search/context/gateway request จนกว่า `finalizeLegacy` จะเปิดใช้
  หลังตรวจต้นฉบับซ้ำ หากต้นฉบับถูกแก้หรือลบระหว่างย้าย (รวมระหว่าง
  finalize) สำเนาของ attempt นั้นถูกถอนออกด้วยเงื่อนไขข้อความตรงเป๊ะ +
  attempt ตรงกันเท่านั้น ข้อมูลที่ผู้ใช้แก้และระเบียนที่แท็บอื่น finalize
  แล้วไม่ถูกแตะ Crash ก่อน finalize: pending ค้างแบบใช้ไม่ได้ retry
  claim ต่อและ finalize ครั้งเดียว ต้นฉบับหายไปแล้ว pending กำพร้าถูก
  เก็บกวาดตอน recovery เบราว์เซอร์ไม่มี Web Locks ใช้ snapshot check +
  attempt ownership ชุดเดียวกัน RAM fallback ไม่ finalize และไม่ลบต้นฉบับ
- **Hidden preview is not consent (P1-07):** แยก latest state ออกจาก
  user-reviewed state (`createMemoryReviewState`) การ render preview จาก
  BroadcastChannel/storage event ขณะตั้งค่าปิด ส่วนความจำพับอยู่ หรือแท็บ
  อยู่เบื้องหลัง เป็นเพียง `noteLatest()` ไม่นับว่าเห็นแล้ว การนับว่าตรวจแล้ว
  เกิดจากการเปิดส่วนความจำ กดตัวชี้ความจำข้างช่องพิมพ์ การแก้เองในแท็บนี้
  หรือกดยืนยันตอนส่งเท่านั้น ตัวชี้แสดงจำนวนรายการที่จะส่งและป้าย
  "ยังไม่ได้ตรวจ" โดยไม่แสดงเนื้อหาแทนการตรวจ ปฏิเสธ = ไม่มี request
  และคืนข้อความที่พิมพ์ไว้ครบ
- **Revision-bound approval (P1-08):** การยืนยันผูกกับ `sentRevision`
  หลังผู้ใช้กดยืนยัน ระบบสร้าง context ใหม่จากข้อมูลล่าสุดและตรวจซ้ำ
  ก่อน gateway request เสมอ หากชุดที่จะส่งเปลี่ยนระหว่างกล่องยืนยันเปิด
  (ลบ ปิด แก้ เพิ่ม เปลี่ยน scope) approval เดิมหมดผลและขอการยืนยันชุด
  ใหม่ ไม่ถือ lock ระหว่างรอผู้ใช้ เพดานรอบยืนยันกันวงวนไม่รู้จบ ครบเพดาน
  แล้วไม่ส่งอะไรเลย
- **ลบความจำ ≠ ลบประวัติแชท:** ข้อความใน UI และกล่องยืนยันระบุชัดว่า
  ลบความจำระยะยาวไม่ลบประวัติในห้องสนทนา และลบห้องสนทนาไม่ลบความจำ

## Stage 2.4 Final Verification

- **Activation ordering (P1-06):** pending copies -> ตรวจต้นฉบับ ->
  เขียน migration journal -> ตรวจซ้ำ -> ลบต้นฉบับ -> activate ->
  ล้าง journal สำเนาจึงอ่าน/ส่งไม่ได้ก่อนการตรวจเสร็จสิ้น Crash แต่ละ
  ขั้นกู้คืนได้: ก่อน journal retry claim, journal+ต้นฉบับอยู่ resume,
  journal+ต้นฉบับหาย finalize จาก journal ครั้งเดียว, activate แล้วแต่
  journal ยังอยู่ recovery ล้าง journal, ไม่มี journal+ต้นฉบับหายทิ้ง
  pending orphan Attempt ID มาจากเนื้อหา snapshot (SHA-256) แท็บที่ย้าย
  ชุดเดียวกันใช้ attempt เดียวกัน ไม่แย่ง journal กัน Save/delete ผ่าน UI
  ใช้ lock เดียวกันและบันทึก intent ตอนคลิก: intent ที่รอระหว่าง
  migration supersede สำเนาที่ย้าย และ save ขณะ journal ค้างยกเลิก
  attempt นั้น (เส้นทางไม่มี Web Locks)
- **Exact-content approval (P1-07/P1-08):** approval เปรียบเทียบ
  `memoryText` ที่จะส่งจริงแบบตรงตัว ไม่ใช้ hash 32-bit อีกต่อไป
  query/scope เปลี่ยนจนชุดที่ส่งต่างจากที่ตรวจ = ยืนยันใหม่เสมอแม้สถานะ
  เดิม หลังยืนยันสร้าง context ใหม่ ชุดเปลี่ยน = approval หมดผลและถาม
  ชุดใหม่ (รวมชุดว่าง) ก่อน dispatch ตรวจซ้ำอีกครั้งและเรียก dispatch
  ทันทีโดยไม่มี await คั่น เนื้อหาที่ออกจากเครื่องคือเนื้อหาที่เพิ่งตรวจ
  ปฏิเสธหรือครบเพดานรอบ = ไม่มี gateway request
