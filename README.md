# QR Absensi

Sistem absensi berbasis QR code sekali pakai. Setiap QR mewakili satu sesi absen: dipindai, isi nama, selesai. QR yang sudah dipakai tidak bisa dipakai lagi. Admin bisa memantau siapa yang absen beserta log percobaan yang gagal.

Dibangun dengan Node.js + Express, HTML/CSS/JavaScript biasa, dan Supabase (Postgres). Demo: https://absenpakaiqr.vercel.app

## Cara kerja

1. Halaman utama (`/`) atau panel admin membuat sesi baru dan menampilkan QR yang mengarah ke `/attendance/<uuid>`.
2. Peserta memindai QR, mengisi nama, lalu mengirimnya.
3. Fungsi database `mark_attendance_once` menandai sesi sebagai terpakai secara atomik. Pemindaian berikutnya mendapat halaman "QR sudah digunakan" (410).
4. Semua percobaan, baik yang berhasil maupun gagal, dicatat di `attendance_logs`.

Server hanya memakai **anon key** Supabase. Akses data admin lewat fungsi `SECURITY DEFINER` yang memeriksa token admin.

## Menjalankan secara lokal

Butuh Node.js 18+ dan sebuah project Supabase.

1. Buka `supabase/schema.sql`, jalankan di SQL Editor Supabase, lalu jalankan juga insert `admin_token_sha256` yang ada di komentar bagian atas file itu setelah mengganti `<SESSION_SECRET_ANDA>` dengan nilai `SESSION_SECRET` milikmu (minimal 20 karakter). Tanpa insert ini panel admin tidak bisa membaca data.
2. Salin konfigurasi lalu isi nilainya:

   ```bash
   cp .env.example .env
   ```

3. Install dan jalankan:

   ```bash
   npm install
   npm start
   ```

   Buka http://localhost:3000; panel admin ada di http://localhost:3000/admin/login.

## Konfigurasi

| Variable | Wajib | Keterangan |
|---|---|---|
| `SUPABASE_URL` | ya | URL project Supabase (alternatif: `NEXT_PUBLIC_SUPABASE_URL` / `VITE_SUPABASE_URL`) |
| `SUPABASE_ANON_KEY` | ya | anon key Supabase (alternatif: `NEXT_PUBLIC_…` / `VITE_…`) |
| `ADMIN_PASSWORD` | ya | password panel admin |
| `SESSION_SECRET` | ya | string acak panjang (≥ 20 karakter) untuk menandatangani cookie admin; **harus sama** dengan yang di-hash di `schema.sql` |
| `APP_URL` | tidak | URL publik untuk link di QR. Jika kosong, dipakai `VERCEL_PROJECT_PRODUCTION_URL`, `VERCEL_URL`, lalu host dari request |
| `PORT` | tidak | default `3000` |

## Rute

| Rute | Fungsi |
|---|---|
| `GET /` | buat QR absen baru |
| `GET /attendance/:sessionId` | form absen (404 jika QR tidak valid, 410 jika sudah dipakai) |
| `POST /api/generate-session` | buat sesi + QR (data URL) |
| `POST /api/attendance/:sessionId` | kirim absen, body `{ name }` |
| `GET /admin`, `GET/POST /admin/login`, `POST /admin/logout` | panel admin (cookie berlaku 2 jam) |
| `GET /api/sessions`, `GET /api/session/:sessionId` | data monitoring (khusus admin) |
| `GET /api/debug/database` | cek koneksi Supabase dan schema (khusus admin) |

## Deploy ke Vercel

`vercel.json` sudah mengarahkan semua rute ke `server.js`. Isi environment variable di Project Settings (centang Production), lalu redeploy.
