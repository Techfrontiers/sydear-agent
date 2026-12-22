# รายงานการทดสอบ / Testing Report

Stage 1 — Foundation & Validation ทดสอบบน Node.js v24.22.1
ทุกเทสต์ใช้ mock ไม่มีการเรียกบริการจริงและไม่ใช้เครดิตจริง

## ผลจริง

| การทดสอบ | วิธี | ผล |
|---|---|---|
| Unit tests เดิม | `node --test` ก่อนแก้ | ผ่าน 8/8 |
| Syntax check | `npm run check` (`node --check` ทุกไฟล์ src/channels/test) | ผ่าน |
| Unit tests รวม | `npm test` | ผ่าน 17/17 |
| Web UI เสิร์ฟจริง | คัดลอกเฉพาะไฟล์เว็บไปโฟลเดอร์ชั่วคราว เสิร์ฟด้วย Python HTTP บน 127.0.0.1 แล้ว curl ทุก asset | 200 ทุกไฟล์ (index, app.js, agent.js, skill.json ทั้งสอง, manifest) |
| Web UI desktop/mobile | DOM double รัน event handler จริงในเทสต์ + ตรวจ viewport meta, media query 640px, โทนสว่างพาสเทลม่วงแบบ static | ผ่านตามขอบเขตนี้ ยังไม่ได้เปิดเบราว์เซอร์จริง |
| Streaming / tool calling | mock SSE: ประกอบอาร์กิวเมนต์ที่แตกเป็นชิ้น, สตรีมขาดถูกปฏิเสธ, tool loop หลายครั้งคง ID | ผ่าน |
| Error handling | mock HTTP 401/402/403/429/500 แปลงเป็นข้อความไทยพร้อมขั้นตอนต่อไป, SSE เสียรูปให้ error ไทย | ผ่าน |
| Timeout / cancellation | mock fetch ค้าง: timeout 10ms ให้ error "ตอบช้าเกินกำหนด", ผู้ใช้กดหยุดได้ AbortError แยกกัน | ผ่าน |
| แยก API Key / permission | เทสต์เว็บเดิม: คีย์ gateway กับ MCP token แยกปลายทาง, ไม่หลุดใน body, MCP token ไม่เก็บลง localStorage, ปฏิเสธอนุมัติแล้วเครื่องมือไม่ถูกเรียก | ผ่าน |
| Telegram | mock: เฉพาะเจ้าของแชทส่วนตัว, offset, /reset, นาฬิกา, config ผิดถูกปฏิเสธ | ผ่าน |
| Docker build/container | เครื่องทดสอบนี้ไม่มี Docker (`docker: command not found`) จึงยังไม่ได้ build จริงในเครื่องนี้ | **ยังไม่ผ่านการยืนยันในเครื่องนี้** — CI จะ build และ smoke test (รันโดยไม่มี config ต้อง fail พร้อมข้อความบอกตัวแปรที่ขาด) |
| Telegram entry โดยไม่มี config | `node channels/telegram.js` | ออกด้วย error บอกตัวแปรที่ต้องตั้ง ตามที่คาด |

## ข้อจำกัด

- ไม่มี credentials จริง จึงไม่ได้ทดสอบ gateway จริง, MCP server จริง,
  Telegram จริง และไม่ได้วัดว่าโมเดลแต่ละตัวรองรับ tool calling จริงแค่ไหน
- Web UI ยังไม่ได้ตรวจด้วยเบราว์เซอร์จริงทั้ง desktop และ mobile
  (ตรวจผ่าน DOM double, การเสิร์ฟไฟล์จริง และ CSS แบบ static เท่านั้น)
- Docker ต้องรอผล CI บน GitHub จึงจะยืนยัน build/container ได้
