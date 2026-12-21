# Prediksi Bola Dunia

Website jadwal pertandingan dan prediksi statistik sepak bola berbasis Node.js.

## Sumber data dan model
- Jadwal serta hasil pertandingan: ESPN public scoreboard endpoint.
- Prediksi: model Poisson sederhana berdasarkan rata-rata gol tim dari hasil historis yang berhasil diperoleh.
- Output: probabilitas 1X2, skor FT, estimasi skor HT, Over/Under 1.5/2.5/3.5, BTTS, dan ekspektasi gol.
- Tidak menggunakan odds bandar dan tidak membutuhkan `ODDS_API_KEY`.

Cakupan kompetisi mengikuti ketersediaan endpoint ESPN `soccer/all`; ini bukan jaminan seluruh liga dunia tercakup. Endpoint ESPN bersifat publik/tidak resmi untuk integrasi ini dan dapat berubah sewaktu-waktu. Prediksi adalah estimasi statistik, bukan jaminan hasil atau rekomendasi taruhan.

## Deploy ke Render
1. Push seluruh isi folder proyek ke branch GitHub yang terhubung ke Render.
2. Render > Web Service > Settings:
   - Build Command: `npm install`
   - Start Command: `npm start`
   - Health Check Path: `/api/health`
3. Environment Variables (opsional):
   - `TZ=Asia/Jakarta`
   - `LOOKAHEAD_DAYS=14`
   - `HISTORY_DAYS=120`
   - `CACHE_TTL_SECONDS=900`
4. Hapus `ODDS_API_KEY` dan `ODDS_API_BASE` lama jika masih ada. Keduanya tidak digunakan.
5. Deploy ulang. Tes `/api/health` dan `/api/football`.

## Lokal
Node.js 20 atau lebih baru:
```bash
npm install
npm start
```
Buka `http://localhost:3000`.
