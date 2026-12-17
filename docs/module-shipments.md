# Shipments Module

Modul ini mengelola pengiriman dokumen ke klien beserta nomor resi kurir. Dikerjakan Finance.

**Authentication:** Bearer token. Permission memakai resource `shipment` (`read`, `create`, `update`).

Alur status:

```
SHIPPED -> DELIVERED -> COMPLETED
```

Aturan bisnis dari PPMI:

- Kapan pengiriman dibuat tergantung permintaan klien: ada yang dikirim bersama polis asli yang sudah ditandatangani, ada yang hanya invoice tanpa menunggu polis. Karena itu membuat pengiriman **tidak** mensyaratkan pembayaran atau polis; cukup invoice yang ada dan belum dihapus.
- Satu invoice untuk satu kapal. Pengiriman kadang digabung (beberapa invoice dalam satu pengiriman) tergantung tingkat urgensi, kadang dipisah karena alamatnya berbeda. Jadi satu pengiriman bisa membawa beberapa invoice, dan satu invoice boleh muncul di lebih dari satu pengiriman.
- Dokumen wajib: RFI, CN/DN, dan cover note **atau** polis. Dokumen boleh diganti selama persyaratan belum lengkap; setelah `COMPLETED` dokumen terkunci.

## Data

| Field | Type | Keterangan |
| --- | --- | --- |
| `_id` | `string` | ID pengiriman. |
| `courier` | `string \| null` | Nama kurir. |
| `trackingNumber` | `string \| null` | Nomor resi. |
| `shipmentDate` | `date \| null` | Tanggal kirim. |
| `receiver` | `string \| null` | Nama penerima. |
| `receiverAddress` | `string \| null` | Alamat penerima. |
| `receivedDate` | `date \| null` | Tanggal diterima, diisi saat `deliver`. |
| `notes` | `string \| null` | |
| `status` | `SHIPPED \| DELIVERED \| COMPLETED` | |
| `invoices` | `array` | Semua invoice di pengiriman: `{ _id, invoiceNumber, status, vesselName }`, urut sesuai waktu ditautkan (lalu nomor invoice). |
| `invoice` | `object \| null` | Invoice pertama dari `invoices`, untuk kompatibilitas frontend lama. Di list `{ _id, invoiceNumber }`, di detail dan hasil aksi `{ _id, invoiceNumber, status }`. |

Relasi pengiriman dan invoice disimpan di tabel `shipment_invoice` (`shipmentId`, `invoiceId`, `createdAt`). Kolom `shipment.invoiceId` sudah dihapus; data lama dipindahkan oleh migrasi.

Dokumen (`ShipmentDocument`): `documentType`, `fileName`, `url`. `documentType` salah satu dari:

| Nilai | Wajib | Keterangan |
| --- | --- | --- |
| `RFI` | Ya | Request for invoice. |
| `CN_DN` | Ya | Credit note / debit note. |
| `COVER_NOTE` | Ya, salah satu | Cover note. Bisa diganti `POLICY`. |
| `POLICY` | Ya, salah satu | Polis. Bisa diganti `COVER_NOTE`. |
| `INVOICE` | Tidak | |
| `OTHER` | Tidak | |

Input tidak peka huruf besar/kecil dan disimpan dalam huruf besar. Spasi, `-`, dan `/` diubah menjadi `_`, jadi `cn-dn`, `CN/DN`, dan `cover note` diterima. Nilai lain ditolak `400`. Dokumen lama yang tipenya teks bebas tetap tampil; untuk checklist tipenya dibandingkan tanpa peduli huruf besar/kecil.

## Endpoint

| Method | Endpoint | Permission | Keterangan |
| --- | --- | --- | --- |
| `POST` | `/shipments` | `shipment:create` | Buat pengiriman untuk satu atau beberapa invoice. Status `SHIPPED`. |
| `POST` | `/invoices/:invoiceId/shipments` | `shipment:create` | Buat pengiriman untuk satu invoice (endpoint lama, tetap berlaku). |
| `GET` | `/shipments` | `shipment:read` | Filter `status`, `invoiceId`, `page`, `limit`. Respons `{ items, total, page, limit }`. |
| `GET` | `/shipments/:id` | `shipment:read` | Detail dengan invoice, dokumen, checklist. |
| `PATCH` | `/shipments/:id` | `shipment:update` | Ubah data pengiriman. Ditolak setelah `COMPLETED`. |
| `POST` | `/shipments/:id/invoices` | `shipment:update` | Tambah invoice. Ditolak setelah `COMPLETED`. |
| `DELETE` | `/shipments/:id/invoices/:invoiceId` | `shipment:update` | Lepas satu invoice, tidak boleh yang terakhir. Ditolak setelah `COMPLETED`. |
| `POST` | `/shipments/:id/deliver` | `shipment:update` | Body `{ receivedDate, receiver? }`. `SHIPPED` menjadi `DELIVERED`. |
| `POST` | `/shipments/:id/complete` | `shipment:update` | `DELIVERED` menjadi `COMPLETED`, dengan syarat di bawah. |
| `POST` | `/shipments/:id/documents` | `shipment:update` | Multipart `file` (maks 50 MB) dan `documentType`. Key S3 `shipments/{id}/{uuid}{ext}`. Ditolak setelah `COMPLETED`. |
| `DELETE` | `/shipments/:id/documents/:documentId` | `shipment:update` | Soft delete dokumen. Ditolak setelah `COMPLETED`. |

Semua aksi yang mengubah pengiriman (buat, ubah, tambah/lepas invoice, deliver, complete) mengembalikan bentuk yang sama dengan detail. Upload dokumen mengembalikan baris dokumen, hapus dokumen mengembalikan `{ _id }`.

### `POST /shipments`

```json
{
  "invoiceIds": ["cmb1inv001", "cmb1inv002"],
  "courier": "JNE",
  "trackingNumber": "JNE123456789",
  "shipmentDate": "2026-12-17",
  "receiver": "Budi Santoso",
  "receiverAddress": "Jl. Jend. Sudirman Kav. 1, Jakarta Pusat",
  "notes": "Urgent, kirim bersamaan"
}
```

- `invoiceIds` wajib, minimal satu, tidak boleh ada duplikat.
- Field lain opsional; teks di-trim dan tidak boleh kosong bila dikirim. `shipmentDate` tanggal ISO.
- Setiap invoice harus ada dan belum dihapus. Bila ada yang tidak ditemukan: `400 Invoices not found: <id>, <id>`.
- Tidak ada syarat status invoice atau polis.

`POST /invoices/:invoiceId/shipments` menerima body yang sama tanpa `invoiceIds`. Invoice di path yang tidak ada: `404 Invoice not found`.

### `GET /shipments`

Query: `status` (`SHIPPED`, `DELIVERED`, `COMPLETED`), `invoiceId` (pengiriman yang membawa invoice ini), `page` (default `1`), `limit` (default `50`, maksimal `200`). Urut terbaru dulu.

### `GET /shipments/:id`

Contoh `data`:

```json
{
  "_id": "cmb1shp001",
  "courier": "JNE",
  "trackingNumber": "JNE123456789",
  "shipmentDate": "2026-12-17T00:00:00.000Z",
  "receiver": "Budi Santoso",
  "receiverAddress": "Jl. Jend. Sudirman Kav. 1, Jakarta Pusat",
  "receivedDate": null,
  "notes": "Urgent, kirim bersamaan",
  "status": "SHIPPED",
  "createdAt": "2026-12-17T03:10:00.000Z",
  "updatedAt": "2026-12-17T03:10:00.000Z",
  "deletedAt": null,
  "invoices": [
    { "_id": "cmb1inv001", "invoiceNumber": "001/PPMI/XII/2026", "status": "PAID", "vesselName": "MV Sinar Jaya" },
    { "_id": "cmb1inv002", "invoiceNumber": "002/PPMI/XII/2026", "status": "UNPAID", "vesselName": "MV Bahari Indah" }
  ],
  "invoice": { "_id": "cmb1inv001", "invoiceNumber": "001/PPMI/XII/2026", "status": "PAID" },
  "documents": [
    {
      "_id": "cmb1doc001",
      "shipmentId": "cmb1shp001",
      "documentType": "RFI",
      "fileName": "rfi.pdf",
      "url": "https://bucket.s3.amazonaws.com/shipments/cmb1shp001/4f1c.pdf",
      "createdAt": "2026-12-17T03:12:00.000Z",
      "updatedAt": "2026-12-17T03:12:00.000Z",
      "deletedAt": null
    }
  ],
  "checklist": [
    { "documentType": "RFI", "required": true, "uploaded": true, "alternatives": [], "satisfied": true },
    { "documentType": "CN_DN", "required": true, "uploaded": false, "alternatives": [], "satisfied": false },
    { "documentType": "COVER_NOTE", "required": true, "uploaded": false, "alternatives": ["POLICY"], "satisfied": false },
    { "documentType": "POLICY", "required": true, "uploaded": false, "alternatives": ["COVER_NOTE"], "satisfied": false },
    { "documentType": "INVOICE", "required": false, "uploaded": false, "alternatives": [], "satisfied": true },
    { "documentType": "OTHER", "required": false, "uploaded": false, "alternatives": [], "satisfied": true }
  ],
  "isDocumentComplete": false
}
```

Checklist berisi satu baris per tipe dokumen:

- `required`: tipe ini ikut dalam salah satu persyaratan.
- `uploaded`: ada dokumen (belum dihapus) dengan tipe ini.
- `alternatives`: tipe lain yang memenuhi persyaratan yang sama. `COVER_NOTE` dan `POLICY` saling menggantikan.
- `satisfied`: persyaratan baris ini sudah terpenuhi, oleh tipe ini atau alternatifnya. Selalu `true` untuk tipe opsional. Jadi bila hanya `POLICY` yang diunggah, baris `COVER_NOTE` tetap `uploaded: false` tetapi `satisfied: true`.
- `isDocumentComplete`: `true` bila semua baris `satisfied`.

### `PATCH /shipments/:id`

Body (semua opsional, kirim `null` untuk mengosongkan): `courier`, `trackingNumber`, `shipmentDate`, `receiver`, `receiverAddress`, `notes`. `COMPLETED`: `400 A completed shipment cannot be changed`.

### `POST /shipments/:id/invoices`

```json
{ "invoiceIds": ["cmb1inv003"] }
```

Aturan sama dengan `invoiceIds` saat membuat. Invoice yang sudah ada di pengiriman dilewati tanpa error; bila semuanya sudah ada, tidak ada yang berubah dan tidak ada log. Error: `404 Shipment not found`, `400 Invoices not found: ...`, `400 A completed shipment cannot be changed`.

### `DELETE /shipments/:id/invoices/:invoiceId`

Relasi dihapus permanen (tabel relasi tidak punya soft delete) dan dicatat di log dengan aksi `DELETE`. Error: `404 Shipment not found`, `404 Invoice is not part of this shipment`, `400 A shipment must keep at least one invoice`, `400 A completed shipment cannot be changed`.

### Dokumen

Upload dan hapus dokumen ditolak setelah `COMPLETED`: `400 Documents of a completed shipment cannot be changed`. Upload ke status itu ditolak sebelum file dikirim ke S3. `documentType` di luar daftar: `400` dari validasi.

## Syarat complete

Semua harus terpenuhi, kalau tidak respons 400 `Shipment cannot be completed: <masalah>; <masalah>; ...` yang menyebut semua kekurangan sekaligus:

1. Status pengiriman `DELIVERED` (kalau tidak: `400 Only a delivered shipment can be completed`).
2. Setiap invoice di pengiriman berstatus `PAID`. Pesan: `invoice <nomor> is not paid (status <status>)`.
3. Untuk setiap polis yang berbeda di balik invoice-invoice tersebut (lewat RFI): polis punya peserta placement, dan setiap peserta yang belum dihapus punya outgoing payment yang belum dihapus dengan status `FULLY_PAID`. Pesan: `policy <nomor> has no placement participants`, `no outgoing payment for <perusahaan, ...> (policy <nomor>)`, `outgoing payment not fully paid for <perusahaan, ...> (policy <nomor>)`. Beberapa invoice yang berbagi satu polis hanya diperiksa sekali.
4. Dokumen wajib lengkap. Pesan: `missing required documents: CN_DN, COVER_NOTE or POLICY`.

Contoh:

```
Shipment cannot be completed: invoice 002/PPMI/XII/2026 is not paid (status UNPAID); no outgoing payment for PT Asuransi ABC (policy POL-2026-001); missing required documents: CN_DN
```

Perubahan status memakai `updateMany` dengan status sebelumnya sebagai syarat, jadi permintaan bersamaan tidak saling menimpa. Syarat complete diperiksa di dalam transaksi yang sama setelah status diubah; bila gagal, transaksi dibatalkan. Tambah/lepas invoice dan upload/hapus dokumen mengunci baris pengiriman dengan syarat status bukan `COMPLETED`, sehingga tidak bisa lolos bersamaan dengan complete. Log `referenceType: SHIPMENT`.
