# SYDEAR Agent

บอทเอเจนต์ส่วนตัวแบบโอเพนซอร์ส (open bot) — ติดตั้งเองได้ คุยสั่งงานได้
ติดตั้งสกิลเพิ่มได้ ต่อเครื่องมือผ่าน MCP ได้ และต่อช่องทางแชทต่างๆ ได้ในระยะต่อไป
ใช้ SYDEAR Gateway เป็นผู้ให้บริการโมเดลเริ่มต้น เครดิตเดียวจบ ไม่ต้องถือคีย์หลายเจ้า

An open-source personal agent bot — self-hostable, with installable skills,
MCP tool support, and chat channels on the roadmap. SYDEAR Gateway is the
default model provider: one account, one credit balance.

## สถานะ / Status

v0.2 preview · เว็บและ Telegram ใช้แกนเดียวกัน ทดสอบด้วยบริการจำลอง
เลือกโมเดลที่รองรับ tool calling เมื่อเปิดเครื่องมือ

### เว็บ / Web

ใช้ static server ในโครงการ เสิร์ฟเฉพาะไฟล์เว็บตาม allowlist
(`index.html`, `manifest.webmanifest`, `src/*.js`, `skills/*/skill.json`)
ไฟล์อื่นใน repo เช่น `.env`, `.git`, tests และ channels อ่านผ่าน HTTP ไม่ได้

```sh
npm run serve:web
```

โหมด Core Server รวมเว็บ GUI, พร็อกซี Gateway/InstaBox ฝั่งเซิร์ฟเวอร์ และบอท Telegram หลายผู้ใช้
ค่าเริ่มต้นเป็น `local` สำหรับรันบนเครื่องตัวเองโดยไม่ต้องล็อกอิน Gateway
โฮสต์ `agent.sydear.space` ตั้ง `SYDEAR_CORE_AUTH_MODE=gateway` เพื่อใช้คุกกี้ `sydear_session`

```sh
npm run start:core
```

รายละเอียดสถาปัตยกรรม ตัวแปรแวดล้อม และตัวอย่าง nginx/systemd อยู่ใน
[docs/core-server-th.md](docs/core-server-th.md) โหมด static `serve:web` ยังใช้ได้ตามเดิม

1. เปิด http://127.0.0.1:8080 ใส่ Gateway key ในตั้งค่า กดบันทึก
2. เปิดนาฬิกาโลก ลองถาม “ใช้นาฬิกาดูเวลาที่โตเกียวให้หน่อย” หรือปิดสกิลทั้งสองเพื่อคุยอย่างเดียว
3. ความจำรายการเก็บใน IndexedDB (ยืนยันก่อนบันทึก) ความจำเดิมใน localStorage แสดงในตัวอย่างก่อนส่งและแนบไปจริงตรงกัน คีย์เก็บใน localStorage แบบไม่เข้ารหัส ใช้เครื่องส่วนตัวเท่านั้น ถ้าเบราว์เซอร์ใช้ IndexedDB ไม่ได้ ระบบเตือนและข้อมูลรายการจะหายเมื่อปิดหน้า ต้นฉบับความจำเดิมจะไม่ถูกลบ
4. เพิ่ม MCP ด้วยชื่อสั้นและ HTTPS URL ใช้ Bearer token แยกเมื่อจำเป็น การเชื่อมต่ออยู่ในหน่วยความจำของหน้าเว็บ ต้องเปิด CORS และ expose Mcp-Session-Id หากใช้ session
5. ตรวจชื่อ ปลายทาง และข้อมูลก่อนอนุญาตทุกครั้ง ผลลัพธ์จะส่งให้โมเดล การหยุดไม่ย้อนงานที่เกิดขึ้นแล้ว เริ่มแชทใหม่เพื่อล้างประวัติเดิม
6. ค่าเริ่มต้นไม่ต่อเครื่อง ถ้าต้องการ InstaBox ให้อ่าน [docs/instabox-setup-th.md](docs/instabox-setup-th.md) แล้วใส่คีย์ `ibk_...` ของคุณเอง

7. โหมด Core Server (เมื่อเข้าสู่ระบบ) มีเครื่องมือค้นเว็บ `web_search` (DuckDuckGo) และอ่านหน้าเว็บ `web_fetch` แบบอ่านอย่างเดียว อนุมัติอัตโนมัติ ผ่านเส้นทาง `POST /api/web/search` และ `POST /api/web/fetch` โดยฝั่งเซิร์ฟเวอร์ป้องกัน SSRF (เฉพาะ http/https, ปฏิเสธ localhost เครือข่ายภายใน link-local และ IPv6 ภายใน ตรวจทุกการเปลี่ยนเส้นทางไม่เกิน 5 ครั้ง จำกัดขนาด 512 KB)
8. ปุ่มไมโครโฟนพิมพ์ด้วยเสียง (ภาษาไทย) และปุ่ม "ฟังคำตอบ" ใช้ Web Speech API ของเบราว์เซอร์ ส่วนห้องสนทนามีช่องค้นหาประวัติแชท (ชื่อห้องและเนื้อหา) กับปุ่ม "ส่งออกแชท (.md)"
9. บอท Telegram อ่านชื่อและบุคลิกผู้ช่วยจากหน้าตั้งค่าทุกครั้งที่ตอบ ไม่ต้องรีสตาร์ตบอท

### Telegram บน VPS / Self-hosted bot

ใช้บอทส่วนตัวแบบ long polling หนึ่ง process ต่อ token ไม่มี webhook
คัดลอก [.env.example](.env.example) ไปเป็นไฟล์ ~/.sydear-agent.env นอก repo
ใส่ค่าจริงแล้วจำกัดสิทธิ์ด้วย chmod 600 ห้ามใส่คีย์จริงลง repo

```dotenv
TELEGRAM_BOT_TOKEN=replace_with_bot_token
TELEGRAM_OWNER_ID=replace_with_numeric_user_id
SYDEAR_API_KEY=replace_with_gateway_key
SYDEAR_MODEL=glm-5.3-flash
SYDEAR_COMPUTE_PROVIDER=none
# INSTABOX_API_KEY=ibk_replace_with_your_own_key
```

Timeout ค่าเริ่มต้นใช้ร่วมกันทั้งเว็บและ Telegram: คำขอโมเดล 90 วินาที ขั้นเครื่องมือ/เครื่อง 180 วินาที ทั้งเทิร์น 10 นาที ปรับได้ด้วย `SYDEAR_LLM_TIMEOUT_MS` `SYDEAR_TOOL_TIMEOUT_MS` `SYDEAR_TURN_TIMEOUT_MS`

รันด้วย Node.js 24 หรือ Docker เลือกวิธีเดียว

```sh
node --env-file="$HOME/.sydear-agent.env" channels/telegram.js
```

```sh
docker build -t sydear-agent .
docker run -d --name sydear-agent --restart unless-stopped --env-file "$HOME/.sydear-agent.env" -v sydear-agent-data:/data sydear-agent
```

รองรับข้อความส่วนตัวจากเจ้าของเท่านั้น ลอง /start ถามเวลา และ /reset
ประวัติอยู่ใน RAM เป็นค่าเริ่มต้น เปิด `SYDEAR_PERSIST_HISTORY=1` เพื่อเก็บประวัติ/offset ใน SQLite (Docker ใช้ volume `/data`) แยกจากเว็บ ค่าเริ่มต้นมีนาฬิกาและไม่มี MCP เมื่อตั้ง `SYDEAR_COMPUTE_PROVIDER=instabox` จะเปิดเครื่องมือเครื่อง โดยงานที่เปลี่ยนเครื่องต้องตอบ `อนุมัติ` ก่อน ข้อความที่ประมวลผลแล้วหรือผลส่งยืนยันไม่ได้จะไม่ถูกทำซ้ำอัตโนมัติหลังรีสตาร์ต คีย์อยู่บน VPS ข้อความผ่าน Telegram และ Gateway คีย์ InstaBox ส่งเฉพาะหัวข้อ `X-API-Key`

### แอป Android / Native Android

แอปเนทีฟ Kotlin + Jetpack Compose อยู่ใน [`android/`](android/) เชื่อม Core ที่ `https://agent.sydear.space`
เข้าสู่ระบบผ่าน Chrome Custom Tabs แล้วแลกรหัสครั้งเดียวเป็นโทเคนมือถือที่เพิกถอนได้
ไม่ใช้ WebView และไม่ห่อเว็บเป็นแอป
แอปส่งชุดเครื่องมือจริงไปยังเกตเวย์ วนเรียกเครื่องมือหลายขั้น และใช้เครื่องมือบนเครื่อง เช่น ตำแหน่ง ปฏิทิน การแจ้งเตือน และโฟลเดอร์ที่ผู้ใช้เลือก
หน้าตั้งค่ามีหมวดเดียวกับเว็บ รวมถึงธีมสว่าง ธีมมืด และตามระบบ

```sh
cd android
./gradlew :app:assembleDebug :app:testDebugUnitTest
```

ไฟล์ APK อยู่ที่ `android/app/build/outputs/apk/debug/app-debug.apk`

### Tests / การทดสอบ

ต้องใช้ Node.js 22 ขึ้นไป (แนะนำ 24) ไม่ต้องติดตั้ง dependency

```sh
npm run check
npm test
```

เทสต์ทั้งหมดใช้บริการจำลอง ไม่ใช้เครดิตจริง ครอบคลุม agent loop, gateway
streaming, MCP, skills, ตัวจัดการเว็บ และ Telegram ส่วน Docker build และ
smoke test รันใน GitHub Actions CI ทุก push และ pull request
รายละเอียดดู [docs/testing-report.md](docs/testing-report.md) และ
[docs/known-issues.md](docs/known-issues.md)

## โมเดล / Models

โมเดลทั้งหมดมาจาก SYDEAR Gateway: glm-5.3-flash (ค่าเริ่มต้น), glm-5.2,
qwen4-35b-a3b, qwen3.5-397b, deepseek-v4.1-flash-1017, gemma-4-31b-it,
gemma-4-26b-a4b-it, nemotron-SEA-LION-v4.8-120b-a12b,
qwen-SEA-LION-v5-397b-a17b-plus

## แผน / Roadmap

- [x] Streaming chat, bounded agent loop, bundled skill toggles, remote MCP tools
- [x] Editable browser memory and private self-hosted Telegram adapter
- [ ] Verify live tool support per model, metering and spending limits
- [x] ComputeProvider `none` (ค่าเริ่มต้น) และ `instabox` ผ่านคีย์ของผู้ใช้เอง — ดู [docs/instabox-setup-th.md](docs/instabox-setup-th.md)
- [ ] [Computer · Bring Your Own Compute (BYOC)](docs/BYOC.md) — optional user-owned cloud sandbox or VPS, billed separately from model usage
- [x] Persistent sessions (opt-in) and user-confirmed long-term memory
- [ ] Permission policies and audited scheduled jobs
- [ ] Skill registry, isolated local runner, PWA and native packaging

See [ARCHITECTURE.md](ARCHITECTURE.md) for module boundaries and limitations.

## License

SYDEAR Agent เผยแพร่ภายใต้ [GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0-only`)

Licensed under the GNU Affero General Public License v3.0 only (AGPL-3.0-only). See [LICENSE](LICENSE).
