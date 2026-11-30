# Insight faktagigi V2 — Realtime Zernio Dashboard

Dashboard realtime `@faktagigi.id` (Instagram & TikTok) yang terhubung langsung ke Zernio MCP melalui proxy aman `/api/zernio`, tanpa butuh `claude.ai` dan tanpa mengekspos API key ke browser/GitHub.

## 1. Jalankan Lokal di Mac (Realtime Sekarang)
```bash
node dev-server.mjs
```
Buka: `http://localhost:3456` (membaca `ZERNIO_API_KEY` dari `.env.local`).

## 2. Push ke GitHub & Deploy ke Vercel (Gratis, 2 Menit)
```bash
git init
git add .
git commit -m "feat: insight faktagigi v2 realtime zernio dashboard"
# Tambahkan remote repo GitHub kamu lalu git push -u origin main
```
Di **Vercel Dashboard**:
1. **Add New Project** → pilih repo GitHub ini.
2. **Environment Variables** → tambahkan:
   - `ZERNIO_API_KEY` = API key Zernio kamu
   - `ADMIN_PASSCODE` = PIN untuk membuka & membalas tab **Komentar** (divalidasi di backend, tidak pernah tersimpan di frontend)
   *(File `.env.local` otomatis diabaikan `.gitignore` agar aman.)*
3. Klik **Deploy** — selesai! URL utama langsung membuka `Insight faktagigiV2.html` dengan data Zernio realtime.
