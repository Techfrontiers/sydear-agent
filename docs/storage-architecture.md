# Storage Architecture

อัปเดต Stage 2.4 — Data Integrity & Reliability

## อินเทอร์เฟซกลาง (`src/storage.js`)

`init / put / get / list / delete / transaction(fn) / close`
ทุกเรคคอร์ดผูก `owner` ไม่มีทางอ่านข้ามเจ้าของ และปฏิเสธฟิลด์ลับ
(`apiKey`, `token`, `password`, `secret`, `authorization`) ไม่ให้ลงที่เก็บ

Store รายงาน `persistent` และ `kind`:

| Adapter | kind | persistent | หมายเหตุ |
|---|---|---|---|
| In-memory | `memory` | `false` | หายเมื่อ reload/restart ใช้เทสต์และ RAM fallback |
| IndexedDB | `indexeddb` | `true` | เบราว์เซอร์ |
| SQLite ไฟล์ | `sqlite` | `true` | self-host, WAL, `synchronous=FULL` |
| SQLite `:memory:` | `sqlite` | `false` | เทสต์เท่านั้น |

ผู้เรียกต้องไม่ลบต้นฉบับข้อมูล (เช่น migration source) เมื่อ
`persistent === false`

## Schema

รุ่น 2 คอลเลกชัน `sessions`, `turns`, `memories`, `meta`
SQLite ตารางเดียว `records(collection, owner, id, data JSON, updated_at)`
primary key `(collection, owner, id)`; IndexedDB object store ต่อคอลเลกชัน
key `owner\0id` + index `owner` Migration รันใน transaction เดียว
ข้อมูลรุ่นใหม่กว่าโปรแกรมถูกปฏิเสธแทนการเขียนทับ

## Transaction Model

- การเขียนและ transaction บน store instance เดียวกันเรียงคิว FIFO
  rollback จึงลบงานที่ผู้เขียนอื่น commit แล้วไม่ได้
- การอ่านรอระหว่าง transaction ค้างอยู่บน instance เดียวกัน
  ข้อมูลที่ยังไม่ commit ไม่ถูกเห็น การอ่านอื่นทำพร้อมกันได้
- Atomicity จริงจาก backend: SQLite `BEGIN IMMEDIATE` +
  `busy_timeout=5000` (ข้าม process ได้), IndexedDB transaction
  readwrite ครอบทุก collection (ข้ามแท็บได้), in-memory snapshot
  ที่ปลอดภัยเพราะถือคิวเขียนตลอด transaction
- Backend ที่ไม่มี transaction จริงถูกปฏิเสธ ไม่มีการจำลอง atomicity
- Nested transaction รวมเป็นหน่วยเดียวกับตัวนอก
- เก็บ transaction ให้สั้น เฉพาะงาน storage ไม่รอเครือข่ายหรือผู้ใช้ข้างใน
  (IndexedDB transaction หมดอายุเมื่อไม่มี request ค้าง)

## Concurrent Access

`appendTurn` ทำใน transaction เดียวครอบ turn record + session metadata
ลำดับ seq, turnCount และ idempotency ของ turn ID จึงถูกต้องแม้เขียน
พร้อมกัน 100 turn หรือหลายแท็บ ลบห้องลบ turn ใน transaction เดียวกัน
ไม่มี orphan record

## Quota / Permission

Quota เต็มและเขียนไม่ได้ (สิทธิ์โฟลเดอร์/volume) แปลงเป็นข้อความไทย
บอกขั้นตอนต่อไป Docker เก็บ SQLite ที่ `/data` volume เจ้าของ `node`
เพราะ `/app` เขียนไม่ได้เมื่อรัน non-root
