# Vouchers Module

Modul ini mencatat voucher pembayaran yang dibuat Finance dan disetujui Direktur.

| `type` | Kegunaan | Tautan |
| --- | --- | --- |
| `PREMIUM_INSURED` | Payment Voucher premi dari tertanggung (klien membayar PPMI). | `invoiceId` wajib, `incomingPaymentId` opsional. |
| `PREMIUM_INSURANCE` | Payment Voucher premi ke asuransi (PPMI membayar insurer). | `outgoingPaymentId` wajib, `outgoingInstallmentId` opsional. |
| `GENERAL` | General Payment: semua pembayaran perusahaan lain (biaya gedung, iuran club, kewajiban lain). | Tidak boleh ada tautan. Satu-satunya jenis yang boleh punya `dueDate`. |
| `OPERATIONAL` | Operational Voucher: pembelian kebutuhan kantor. | Tidak boleh ada tautan. `description` wajib. |
| `PETTY_CASH` | Petty Cash: pengisian kas kecil per periode. Periode ditulis di `description`. | Tidak boleh ada tautan. `description` wajib. |

```
DRAFT -> WAITING_APPROVAL -> APPROVED -> (GENERAL, OPERATIONAL, PETTY_CASH) mark-paid
  ^             |
  |             +-> REJECTED -> (ubah) -> WAITING_APPROVAL
  +-- ubah / hapus (DRAFT, REJECTED)
```

---

## 1. Data voucher

| Field | Type | Keterangan |
| --- | --- | --- |
| `_id` | `string` | ID voucher. |
| `voucherNumber` | `string` | Nomor resmi Finance, unik. Formatnya mengikuti seri jenisnya (lihat "Nomor otomatis" di bagian 3), misalnya `037/PV-PPMI/11/2026` atau `001/OPV-PPMI/06-2026`. |
| `type` | `'PREMIUM_INSURED' \| 'PREMIUM_INSURANCE' \| 'GENERAL' \| 'OPERATIONAL' \| 'PETTY_CASH'` | Jenis voucher. |
| `status` | `'DRAFT' \| 'WAITING_APPROVAL' \| 'APPROVED' \| 'REJECTED'` | Status. |
| `voucherDate` | `string (ISO)` | Tanggal voucher. Menentukan bulan nomor. |
| `dueDate` | `string \| null` | Jatuh tempo, hanya `GENERAL`. |
| `currency` | `'IDR' \| 'USD'` | Mata uang. |
| `amount` | `string` (decimal) | Nominal, > 0, maksimal 2 desimal. |
| `amountInWords` | `string` | Terbilang bahasa Inggris, sama dengan invoice. Dihitung ulang setiap create/update. |
| `description` | `string \| null` | Keterangan. Wajib untuk `GENERAL`, `OPERATIONAL`, dan `PETTY_CASH`. |
| `payee` | `string \| null` | Penerima/pembayar. Wajib untuk `GENERAL`. |
| `bankId`, `bankName`, `bankAccountName`, `bankAccountNumber` | `string \| null` | "Name Bank Of Account": bank perusahaan dari master Bank, disalin saat dipilih. |
| `invoiceId`, `incomingPaymentId`, `outgoingPaymentId`, `outgoingInstallmentId` | `string \| null` | Tautan sesuai `type`. Tautan yang tidak dipakai jenisnya selalu `null`. |
| `signedByName` | `string \| null` | "Sign for and on behalf of" (pembuat). Default nama pengguna yang membuat. |
| `acknowledgedByName` | `string \| null` | Nama Head Operasional yang dicetak. Teks bebas, tanpa approval di sistem. |
| `createdById` | `string \| null` | Pembuat. |
| `submittedAt` | `string \| null` | Waktu terakhir diajukan. |
| `approvedById`, `approvedByName`, `approvedAt` | `string \| null` | Direktur yang menyetujui. |
| `rejectionNotes` | `string \| null` | Alasan penolakan terakhir. Dikosongkan saat diajukan ulang. |
| `paidAt` | `string \| null` | Tanggal dibayar (`GENERAL`, `OPERATIONAL`, `PETTY_CASH`). |

Detail dan daftar juga berisi ringkasan tautan:

| Field | Isi |
| --- | --- |
| `invoice` | `_id`, `invoiceNumber`, `billToName`, `vesselName`, `currency`, `balanceDue`, `status` |
| `incomingPayment` | `_id`, `receiptNumber`, `paymentDate`, `amount`, `currency`, `status` |
| `outgoingPayment` | `_id`, `amount`, `currency`, `status`, `insurerName`, `policyNumber` |
| `outgoingInstallment` | `_id`, `installmentOrder`, `amount`, `dueDate`, `paymentDate` (`null` = cicilan baru direncanakan) |
| `documents` | Lampiran yang belum dihapus, terlama dulu: `_id`, `fileName`, `url`, `mimeType`, `createdAt` |

## 2. Endpoint

**Authentication:** Bearer token. Permission mengikuti resource `voucher`.

| Method | Endpoint | Permission | Keterangan |
| --- | --- | --- | --- |
| `GET` | `/vouchers` | `voucher:read` | Daftar voucher. |
| `GET` | `/vouchers/:id` | `voucher:read` | Detail voucher dan ringkasan tautan. |
| `POST` | `/vouchers` | `voucher:create` | Membuat voucher `DRAFT`. |
| `PATCH` | `/vouchers/:id` | `voucher:update` | Mengubah voucher `DRAFT`/`REJECTED`. |
| `DELETE` | `/vouchers/:id` | `voucher:delete` | Soft delete, hanya `DRAFT`/`REJECTED`. |
| `POST` | `/vouchers/:id/submit` | `voucher:update` | Ajukan ke Direktur. |
| `POST` | `/vouchers/:id/approve` | `voucher:approve` | Direktur menyetujui. |
| `POST` | `/vouchers/:id/reject` | `voucher:approve` | Direktur menolak (`notes` wajib). |
| `POST` | `/vouchers/:id/mark-paid` | `voucher:update` | Catat tanggal bayar voucher `GENERAL` yang `APPROVED`. |
| `POST` | `/vouchers/:id/documents` | `voucher:update` | Unggah lampiran (lihat bagian 5). |
| `DELETE` | `/vouchers/:id/documents/:documentId` | `voucher:update` | Hapus lampiran, hanya `DRAFT`/`REJECTED`. |

**Query `GET /vouchers`:** `type`, `status`, `currency`, `q` (mengandung teks di `voucherNumber`, `payee`, atau `description`, tidak peka huruf besar), `voucherDateFrom`, `voucherDateTo`, `dueDateFrom`, `dueDateTo` (batas inklusif), `invoiceId`, `outgoingPaymentId`, `page` (default `1`), `limit` (default `50`, maksimal `200`). Urutan: `voucherDate` terbaru, lalu `createdAt` terbaru. Hasil: `{ items, total, page, limit }`.

## 3. Membuat dan mengubah

**Body `POST /vouchers`:**

```json
{
  "type": "GENERAL",
  "voucherDate": "2026-11-20",
  "dueDate": "2026-11-30",
  "currency": "IDR",
  "amount": "15000000",
  "payee": "PT Graha Perkantoran",
  "description": "Biaya service charge gedung November 2026",
  "bankId": "clbank...bca",
  "acknowledgedByName": "Budi Santoso"
}
```

| Field | Wajib | Aturan |
| --- | --- | --- |
| `type` | ya | `PREMIUM_INSURED`, `PREMIUM_INSURANCE`, `GENERAL`, `OPERATIONAL`, `PETTY_CASH`. |
| `voucherNumber` | tidak | Bila diisi dipakai apa adanya; bila sudah dipakai: `400 Voucher number is already used`. Bila kosong dibuat otomatis. |
| `voucherDate` | tidak | Default hari ini (Asia/Jakarta). |
| `dueDate` | tidak | Hanya `GENERAL`; jenis lain: `400 Only GENERAL vouchers can have a due date`. |
| `currency` | tergantung | `IDR`/`USD`. Default dari tautan (lihat di bawah). Wajib untuk `GENERAL`. Default `IDR` untuk `OPERATIONAL` dan `PETTY_CASH`. |
| `amount` | tergantung | String/number, > 0, maksimal 2 desimal. Default dari tautan. Wajib untuk `GENERAL`, `OPERATIONAL`, dan `PETTY_CASH`. |
| `payee` | tergantung | Wajib untuk `GENERAL`. Default dari tautan. |
| `description` | tergantung | Wajib untuk `GENERAL`, `OPERATIONAL`, dan `PETTY_CASH`. |
| `bankId` | tidak | Harus bank yang ada (`400 Bank not found`). Nama dan rekening disalin. |
| `invoiceId`, `incomingPaymentId` | tergantung | Hanya `PREMIUM_INSURED`. |
| `outgoingPaymentId`, `outgoingInstallmentId` | tergantung | Hanya `PREMIUM_INSURANCE`. |
| `signedByName` | tidak | Default nama pembuat. |
| `acknowledgedByName` | tidak | Teks bebas. |

**Default dari tautan** (hanya bila field tidak dikirim):

| `type` | `currency` | `amount` | `payee` |
| --- | --- | --- | --- |
| `PREMIUM_INSURED` | mata uang invoice | nominal incoming payment bila ada, kalau tidak `balanceDue` invoice | `billToName` invoice |
| `PREMIUM_INSURANCE` | mata uang outgoing payment | nominal cicilan bila ada, kalau tidak nominal outgoing payment | nama perusahaan asuransi |

`incomingPaymentId` harus milik invoice yang sama, `outgoingInstallmentId` harus milik outgoing payment yang sama.

**Nomor otomatis** menurut bulan `voucherDate`, mulai `001` setiap bulan. Ada tiga seri, masing-masing dengan urutannya sendiri:

| Seri | Jenis | Format | Contoh |
| --- | --- | --- | --- |
| Payment Voucher | `PREMIUM_INSURED`, `PREMIUM_INSURANCE`, `GENERAL` | `NNN/PV-PPMI/MM/YYYY` | `037/PV-PPMI/11/2026` |
| Operational Voucher | `OPERATIONAL` | `NNN/OPV-PPMI/MM-YYYY` | `001/OPV-PPMI/06-2026` |
| Petty Cash | `PETTY_CASH` | `NNN/FIN-PPMI/MM-YYYY` | `001/FIN-PPMI/06-2026` |

Semua nomor yang cocok dengan format seri ikut dihitung, termasuk voucher yang dihapus dan nomor yang diketik manual di voucher `GENERAL` sebelum jenis `OPERATIONAL` dan `PETTY_CASH` ada. Bila nomor bentrok karena dibuat bersamaan, nomor berikutnya dicoba lagi sampai 3 kali.

**`PATCH /vouchers/:id`:** semua field opsional dengan aturan yang sama. Hanya status `DRAFT` atau `REJECTED`. Voucher `REJECTED` yang diubah tetap `REJECTED` sampai diajukan ulang. Bila `type` atau tautan berubah dan `amount`/`currency`/`payee` tidak dikirim, nilainya diisi ulang dari tautan baru. Tautan atau `dueDate` lama yang tidak cocok dengan jenis baru dikosongkan otomatis. `voucherDate` yang diubah tidak mengubah nomor. `type` hanya boleh berganti di dalam seri nomor yang sama; misalnya `GENERAL` ke `OPERATIONAL` ditolak dengan `400 A GENERAL voucher cannot become OPERATIONAL: they use different number series, so create a new voucher`.

## 4. Alur status

| Aksi | Dari | Ke | Catatan |
| --- | --- | --- | --- |
| Ubah, hapus | `DRAFT`, `REJECTED` | sama / dihapus | Status lain: `400`. |
| `submit` | `DRAFT`, `REJECTED` | `WAITING_APPROVAL` | Mengisi `submittedAt`, mengosongkan `rejectionNotes`. |
| `approve` | `WAITING_APPROVAL` | `APPROVED` | Mengisi `approvedById`, `approvedByName`, `approvedAt`. Pembuat voucher tidak boleh menyetujui sendiri (`403`), kecuali SUPERADMIN. |
| `reject` | `WAITING_APPROVAL` | `REJECTED` | Body `{ "notes": "..." }` wajib. |
| `mark-paid` | `APPROVED` (`GENERAL`, `OPERATIONAL`, `PETTY_CASH`) | sama | Body `{ "paidAt": "2026-12-01" }`. Hanya sekali. Jenis lain: `400 Only GENERAL, OPERATIONAL and PETTY_CASH vouchers can be marked as paid`. |

Setiap perubahan memakai `updateMany` yang dijaga status lama. Bila voucher berubah bersamaan: `400 Voucher changed concurrently; retry the request`. Voucher tidak ditemukan atau sudah dihapus: `404 Voucher not found`.

## 5. Lampiran

Lampiran voucher, misalnya nota toko atau bukti transfer, disimpan di tabel `voucher_document`.

**`POST /vouchers/:id/documents`**: `multipart/form-data` dengan satu field `file`. PDF atau gambar, maksimal 50 MB. Isi file harus cocok dengan tipenya, jadi file teks yang diberi nama `.pdf` ditolak. Boleh di status apa pun, termasuk setelah `APPROVED`, supaya bukti transfer bisa menyusul. Respons `201`:

```json
{ "_id": "cmvdoc001", "fileName": "nota-atk.jpg", "url": "https://.../vouchers/cmv01voucher001/4f1c.jpg", "mimeType": "image/jpeg", "createdAt": "2026-12-27T03:00:00.000Z" }
```

**`DELETE /vouchers/:id/documents/:documentId`**: soft delete. Hanya selama voucher `DRAFT` atau `REJECTED`, supaya lampiran yang sudah dilihat penyetuju tetap tersimpan. Respons `{ "_id": "cmvdoc001" }`.

Error:

| Kode | Pesan |
| --- | --- |
| `400` | `Validation failed (current file type is ..., expected type is ...)` bila tipe atau isi file tidak sesuai, atau file tidak dikirim. |
| `400` | `Attachments can only be removed while the voucher is in DRAFT or REJECTED status` |
| `404` | `Voucher not found`, `Voucher document not found` |

## 6. Log

Buat, ubah, hapus, submit, approve, reject, mark-paid, serta unggah dan hapus lampiran dicatat di tabel `log` dengan `referenceType = VOUCHER`.
