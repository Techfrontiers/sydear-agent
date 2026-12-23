# SYDEAR Agent Core Server (Stage 3.2)

Core Server คือโปรเซส Node.js ที่เสิร์ฟหน้าเว็บชุดเดิม พร้อม API หลายผู้ใช้
เก็บการตั้งค่าต่อ `user_id` เข้ารหัสคีย์ไว้ที่เซิร์ฟเวอร์ และเรียก SYDEAR Gateway
กับ InstaBox จากฝั่งเซิร์ฟเวอร์ จึงไม่ติด CORS ของเบราว์เซอร์

เอกสารนี้เป็นคู่มือติดตั้ง **ไม่ได้แก้เซิร์ฟเวอร์ production ให้**

## สถาปัตยกรรม

```text
เบราว์เซอร์ (agent.sydear.space)
  cookie sydear_session  (Domain=.sydear.space)
        |
        v
nginx -> Core Server 127.0.0.1:8080
        |-- GET  /api/health                 สาธารณะ
        |-- GET  /api/me                     ตรวจสมาชิก
        |-- GET/PUT /api/settings            ตั้งค่ารายผู้ใช้ (คีย์ถูกปิดบัง)
        |-- GET/PUT /api/identity            ชื่อและบุคลิกของผู้ช่วยรายผู้ใช้ (agent_name ไม่เกิน 40, agent_persona ไม่เกิน 500 ตัวอักษร)
        |-- GET /api/account-status          สรุปบัญชีแบบสด (เครดิต SPU จาก Gateway, ฟีเจอร์ที่เปิดอยู่) ไม่มีคีย์หรือข้อมูลลับ
        |-- POST /api/gateway/issue-key      ออกคีย์ผ่าน Gateway
        |-- POST /api/gateway/chat           พร็อกซี SSE
        |-- /api/compute/*                   พร็อกซี InstaBox
        +-- Telegram long polling รายผู้ใช้

Core Server --cookie--> SYDEAR Gateway  http://127.0.0.1:28080
            --Bearer sk-syd-...--------> /v1/chat/completions
            --X-API-Key ibk_...--------> InstaBox
```

โหมดยืนยันตัวตน:

| โหมด | ใช้เมื่อ | ผู้ใช้ |
|---|---|---|
| `local` (ค่าเริ่มต้นของ `npm run start:core`) | self-host บนเครื่องตัวเอง | `local-owner` ไม่ต้องล็อกอิน Gateway |
| `gateway` | โฮสต์ `agent.sydear.space` | อ่าน `user_id` จาก `GET /v1/auth/me` ด้วยคุกกี้ `sydear_session` หรือโทเคนมือถือ `Authorization: Bearer syd_mob_...` |

แอป Android เปิด `/mobile/authorize` ใน Custom Tabs หลังผู้ใช้ล็อกอินด้วยคุกกี้เดิม เซิร์ฟเวอร์ออกรหัสครั้งเดียวแบบ PKCE แล้วแลกที่ `POST /api/mobile/token` เป็นโทเคนที่เพิกถอนได้ คุกกี้เว็บยังใช้ได้ตามเดิม และคำขอที่มี Bearer จะไม่ย้อนไปใช้คุกกี้

ผู้ใช้ที่ไม่มีคุกกี้ คุกกี้ใช้ไม่ได้ หรือถูกแบน ได้ `401` พร้อม `loginUrl`
(ค่าเริ่มต้น `https://portal.sydear.space`)

หน้าเว็บเรียก `GET /api/me` ตอนเปิด ถ้าได้ `404` เพราะรันด้วย `npm run serve:web`
จะกลับไปใช้โหมด static เดิม คีย์อยู่ในเบราว์เซอร์ตามเดิม

## ความลับ

- เก็บใน SQLite (`SYDEAR_CORE_DB_PATH`, ค่าเริ่มต้น `./data/sydear-core.db`)
- `sydearApiKey`, `instaboxApiKey`, `telegramBotToken` เข้ารหัส AES-256-GCM
- มาสเตอร์คีย์มาจาก `SYDEAR_CORE_MASTER_KEY` หรือไฟล์ `0600`
- API ส่งกลับได้เฉพาะธงและค่าปิดบัง เช่น `ibk_...a1b2`
- ทุกคำสั่งในฐานข้อมูลผูก `user_id` ผู้ใช้คนหนึ่งอ่านของอีกคนไม่ได้

โหมด `gateway` ต้องมี `SYDEAR_CORE_MASTER_KEY` หรือไฟล์คีย์สิทธิ์ `0600`
ถ้ายังไม่มี ระบบจะสร้างไฟล์คีย์ท้องถิ่นและเตือนใน log ห้ามใช้ไฟล์ชั่วคราวนี้บนโฮสต์จริงโดยไม่สำรอง

## ตัวแปรแวดล้อม

คัดลอกจาก [`.env.example`](../.env.example) แล้ว `chmod 600` ไฟล์จริงนอก repo

| ตัวแปร | ความหมาย |
|---|---|
| `SYDEAR_CORE_AUTH_MODE` | `local` หรือ `gateway` |
| `SYDEAR_CORE_HOST` / `SYDEAR_CORE_PORT` | ค่าเริ่มต้น `127.0.0.1` และ `8080` |
| `SYDEAR_CORE_DB_PATH` | ไฟล์ SQLite |
| `SYDEAR_CORE_MASTER_KEY` | มาสเตอร์คีย์ แนะนำ hex 64 ตัว |
| `SYDEAR_CORE_KEY_PATH` | ไฟล์คีย์สำรองเมื่อไม่ได้ตั้งมาสเตอร์คีย์ |
| `SYDEAR_GATEWAY_INTERNAL_URL` | ค่าเริ่มต้น `http://127.0.0.1:28080` |
| `SYDEAR_LOGIN_URL` | ค่าเริ่มต้น `https://portal.sydear.space` |
| `SYDEAR_INSTABOX_BASE_URL` | ใช้ตอนทดสอบเท่านั้น ค่าเริ่มต้นคือ API ของ InstaBox |

สร้างมาสเตอร์คีย์:

```sh
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

## รันเอง

ต้องใช้ Node.js 22 ขึ้นไป ไม่ต้องติดตั้งแพ็กเกจเพิ่ม

```sh
# self-host บนเครื่องตัวเอง
SYDEAR_CORE_AUTH_MODE=local npm run start:core

# โฮสต์ที่ผูกกับสมาชิก SYDEAR
SYDEAR_CORE_AUTH_MODE=gateway \
SYDEAR_CORE_MASTER_KEY=replace_with_64_hex_chars \
SYDEAR_GATEWAY_INTERNAL_URL=http://127.0.0.1:28080 \
npm run start:core
```

เปิด http://127.0.0.1:8080 แล้วตั้งค่าทุกอย่างในหน้าเว็บได้ โดยไม่ต้องวางคีย์ใน `.env` ของผู้ใช้แต่ละคน

โหมด static เดิมยังใช้ได้:

```sh
npm run serve:web
```

## ตัวอย่าง nginx สำหรับ agent.sydear.space

วางเป็นเทมเพลตเท่านั้น อย่าเพิ่งแก้เครื่อง production จากเอกสารนี้

```nginx
server {
  listen 443 ssl http2;
  server_name agent.sydear.space;

  # ssl_certificate / ssl_certificate_key ตามใบรับรองของโฮสต์

  location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header Cookie $http_cookie;
    proxy_buffering off;
    proxy_read_timeout 600s;
  }
}
```

คุกกี้ `sydear_session` ที่ Gateway ตั้ง `Domain=.sydear.space` จะถูกส่งมาที่ `agent.sydear.space` อัตโนมัติ
Core ส่งต่อเฉพาะคุกกี้นี้ไปที่ Gateway ภายในเครื่อง

## ตัวอย่าง systemd

```ini
[Unit]
Description=SYDEAR Agent Core Server
After=network.target

[Service]
Type=simple
User=sydear
WorkingDirectory=/opt/sydear-agent
EnvironmentFile=/etc/sydear-agent/core.env
ExecStart=/usr/bin/node scripts/serve-core.mjs
Restart=on-failure
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
```

ตัวอย่าง `/etc/sydear-agent/core.env` สิทธิ์ `0600`:

```dotenv
SYDEAR_CORE_AUTH_MODE=gateway
SYDEAR_CORE_HOST=127.0.0.1
SYDEAR_CORE_PORT=8080
SYDEAR_CORE_DB_PATH=/var/lib/sydear-agent/sydear-core.db
SYDEAR_CORE_MASTER_KEY=replace_with_64_hex_chars
SYDEAR_GATEWAY_INTERNAL_URL=http://127.0.0.1:28080
SYDEAR_LOGIN_URL=https://portal.sydear.space
```

อย่าใส่คีย์ผู้ใช้ลงไฟล์นี้ คีย์ SYDEAR / InstaBox / Telegram ของแต่ละคนตั้งจากหน้าเว็บ

## ความเข้ากันได้

- เทสต์เดิมและ `npm run serve:web` ต้องทำงานต่อได้
- ไม่มี dependency npm ภายนอก ใช้เฉพาะโมดูลใน Node
- InstaBox จากเบราว์เซอร์ในโหมด Core วิ่งผ่าน `/api/compute/*` เท่านั้น
- การอนุมัติงานเครื่องรายครั้งยังอยู่ที่หน้าเว็บเหมือนเดิม
