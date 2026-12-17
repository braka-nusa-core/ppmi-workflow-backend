# Payments Module

Modul ini mengelola pembayaran dari klien (incoming payment, AR), pembayaran ke penanggung (outgoing payment, AP), dan persetujuan atasan Finance (Head Finance) untuk refund dan penghapusan pembayaran.

**Authentication:** Bearer token. Permission memakai resource `payment` (`read`, `create`, `update`, `approve`). `payment:approve` dimiliki unit **Head Finance**. SUPERADMIN lolos semua permission.

Catatan: satu `IncomingPayment` adalah satu pembayaran yang diterima. Beberapa pembayaran pada satu invoice membentuk cicilan.

Semua jumlah uang dihitung dengan `Decimal` (tanpa float) dan dikirim sebagai angka atau string dengan maksimal 2 desimal. Respons mengembalikan nilai uang sebagai string. Field `id` dikembalikan sebagai `_id`.

---

## 1. Incoming payment (dari klien)

| Field | Type | Keterangan |
| --- | --- | --- |
| `_id` | `string` | ID pembayaran. |
| `invoiceId` | `string` | Invoice yang dibayar. |
| `paymentDate` | `date` | Tanggal pembayaran diterima. |
| `amount` | `decimal` | Jumlah, lebih dari 0, maksimal 2 desimal. |
| `currency` | `string` | Disalin dari invoice. |
| `paymentMethod` | `string \| null` | Teks bebas, misalnya `TRANSFER`. |
| `bankId` | `string \| null` | Bank penerima. |
| `receiptNumber` | `string \| null` | Nomor kuitansi, unik (termasuk pembayaran yang sudah dihapus). Lihat format di bawah. |
| `proofOfPaymentUrl` | `string \| null` | Bukti pembayaran di S3. |
| `status` | `PAID \| REFUNDED` | |
| `notes` | `string \| null` | |
| `recordedById` | `string` | User yang mencatat. |
| `verificationStatus` | `PENDING \| VERIFIED \| REJECTED` | Verifikasi Head Finance. Default `PENDING`. |
| `verifiedById` / `verifiedAt` / `verificationNotes` | | Siapa, kapan, dan catatan verifikasi. |
| `verifiedBy` | `{ _id, fullname } \| null` | Hanya di respons list/detail. |
| `pendingApproval` | `object \| null` | Hanya di respons list/detail. Permintaan refund/hapus yang masih `PENDING`: `{ _id, action, reason, requestedById, requestedBy, createdAt }`. |

### Nomor kuitansi

Format resmi Finance: `NNN/{KODE_TIPE}-PPMI/{BULAN_ROMAWI}/{YYYY}`, contoh `048/HM-PPMI/X/2026`.

- `KODE_TIPE` adalah `InsuranceType.code` dari polis invoice (Invoice → RequestInvoice → Policy → InsuranceType), misalnya `HM`, `CARGO`, `PNI`.
- Bulan dan tahun diambil dari `paymentDate` (tanggal UTC, sama seperti nomor invoice memakai `issueDate`).
- Urutan 3 digit, mulai `001` setiap bulan, terpisah per kode tipe. Pembayaran yang sudah dihapus tetap dihitung agar nomor tidak dipakai ulang.
- Bila Finance mengetik nomor sendiri, nomor itu dipakai apa adanya. Nomor yang sudah dipakai ditolak `400 Receipt number is already used`.
- Nomor yang dibuat otomatis dicoba ulang sampai 3 kali bila bentrok dengan pembayaran lain yang dicatat bersamaan.

### Endpoint

| Method | Endpoint | Permission | Keterangan |
| --- | --- | --- | --- |
| `GET` | `/invoices/:invoiceId/incoming-payments` | `payment:read` | Daftar pembayaran dan ringkasan `{ balanceDue, paid, remaining, status }`. |
| `GET` | `/incoming-payments/:id` | `payment:read` | Detail pembayaran, termasuk `invoice`, `verifiedBy`, `pendingApproval`. |
| `POST` | `/invoices/:invoiceId/incoming-payments` | `payment:create` | Catat pembayaran. |
| `POST` | `/incoming-payments/:id/proof` | `payment:update` | Unggah bukti (multipart `file`, PDF atau gambar, maks 50 MB). Key S3 `payments/incoming/{id}/{uuid}{ext}`. |
| `PATCH` | `/incoming-payments/:id` | `payment:update` | Ubah `paymentDate`, `amount`, `paymentMethod`, `bankId`, `receiptNumber`, `notes`. |
| `POST` | `/incoming-payments/:id/verify` | `payment:approve` | Body `{ status: 'VERIFIED' \| 'REJECTED', notes? }`. `notes` wajib untuk `REJECTED`. |
| `POST` | `/incoming-payments/:id/refund` | `payment:update` | Body `{ reason }`. **Membuat permintaan** `INCOMING_REFUND`, belum me-refund. |
| `DELETE` | `/incoming-payments/:id` | `payment:update` | Body JSON `{ reason }`. **Membuat permintaan** `INCOMING_DELETE`, belum menghapus. |

### Aturan

- Invoice harus ada, tidak terhapus, dan belum `PAID`.
- `amount` tidak boleh melebihi sisa tagihan: `balanceDue` dikurangi jumlah pembayaran `PAID` yang belum dihapus. Saat `PATCH`, pembayaran itu sendiri tidak ikut dihitung. Jumlah pembayaran `REFUNDED` tidak bisa diubah.
- Setelah setiap tulis, dalam transaksi yang sama, status invoice dihitung ulang dari pembayaran `PAID` yang belum dihapus: 0 menjadi `UNPAID`, di bawah `balanceDue` menjadi `PARTIALLY_PAID`, sama atau lebih menjadi `PAID`. Fungsinya `recomputeInvoiceStatus` di `src/payments/payment.util.ts`. **Verifikasi tidak memengaruhi status invoice.**
- Baris invoice dikunci selama transaksi agar dua pembayaran bersamaan tidak sama-sama lolos pengecekan sisa.
- Invoice tanpa `balanceDue` tidak bisa menerima pembayaran, dan tidak pernah berstatus `PAID`.
- Log `referenceType: INCOMING_PAYMENT`.
- Daftar dan detail membawa `amountInWords` per pembayaran (IDR atau USD; mata uang lain `null`).

### Verifikasi (Head Finance)

- Hanya pembayaran `PENDING` yang bisa diverifikasi atau ditolak (`400 Payment is not waiting for verification`).
- Pencatat pembayaran tidak boleh memverifikasi pembayarannya sendiri, kecuali SUPERADMIN (`403`).
- Pembayaran `VERIFIED` tidak bisa mengubah `amount`, `paymentDate`, `bankId`, atau `receiptNumber` (`400`). Mengirim nilai yang sama tetap boleh. `notes`, `paymentMethod`, dan unggah bukti tetap boleh.
- Mengubah pembayaran `REJECTED` (PATCH atau unggah bukti) mengembalikannya ke `PENDING` dan mengosongkan `verifiedById`, `verifiedAt`, `verificationNotes`.
- Log: `APPROVE` untuk `VERIFIED`, `REJECT` untuk `REJECTED`.

---

## 2. Persetujuan refund dan hapus (`/payment-approvals`)

Refund dan penghapusan pembayaran yang sudah tercatat selalu menunggu persetujuan Head Finance. Model `PaymentApprovalRequest`:

| Field | Keterangan |
| --- | --- |
| `action` | `INCOMING_REFUND`, `INCOMING_DELETE`, `OUTGOING_INSTALLMENT_DELETE`. |
| `status` | `PENDING`, `APPROVED`, `REJECTED`, `CANCELLED`. |
| `incomingPaymentId` / `outgoingInstallmentId` | Target permintaan. |
| `reason` | Alasan pemohon (wajib). |
| `requestedById`, `requestedBy` | Pemohon. |
| `decidedById`, `decidedBy`, `decidedAt`, `decisionNotes` | Yang memutuskan (atau yang membatalkan). |
| `target` | Ringkasan target, lihat di bawah. |

`target` untuk pembayaran masuk: `{ type: 'INCOMING_PAYMENT', incomingPaymentId, invoiceId, invoiceNumber, receiptNumber, amount, currency, paymentStatus, isDeleted }`.
Untuk cicilan ke penanggung: `{ type: 'OUTGOING_INSTALLMENT', outgoingInstallmentId, outgoingPaymentId, installmentOrder, amount, currency, dueDate, paymentDate, insuranceCompanyName, policyId, policyNumber, isDeleted }`.

| Method | Endpoint | Permission | Keterangan |
| --- | --- | --- | --- |
| `GET` | `/payment-approvals?status=&action=&page=&limit=` | `payment:read` | Terbaru dulu. `page` default 1, `limit` default 50 (maks 200). Respons `{ items, total, page, limit }`. |
| `GET` | `/payment-approvals/:id` | `payment:read` | Detail. |
| `POST` | `/payment-approvals/:id/approve` | `payment:approve` | Body `{ notes? }`. Menjalankan aksi dalam transaksi yang sama. |
| `POST` | `/payment-approvals/:id/reject` | `payment:approve` | Body `{ notes }` wajib. Target tidak berubah. |
| `POST` | `/payment-approvals/:id/cancel` | `payment:update` | Hanya pemohon (atau SUPERADMIN). |

### Aturan

- Satu target hanya boleh punya satu permintaan `PENDING` (`409`). Refund hanya untuk pembayaran `PAID`.
- Yang memutuskan tidak boleh pemohon sendiri, kecuali SUPERADMIN (`403`).
- Approve: `INCOMING_REFUND` → status pembayaran `REFUNDED`; `INCOMING_DELETE` → soft delete pembayaran; `OUTGOING_INSTALLMENT_DELETE` → soft delete cicilan. Lalu status invoice / outgoing payment dihitung ulang. Bila target sudah tidak valid (sudah dihapus, sudah di-refund), respons `400` dan permintaan tetap `PENDING`.
- Semua perubahan status dijaga dengan `updateMany` bersyarat `status: PENDING`; keputusan ganda menghasilkan `400 Approval request is no longer pending`.
- Log ditulis pada target (`INCOMING_PAYMENT` dengan id pembayaran, atau `OUTGOING_PAYMENT` dengan id outgoing payment): `CREATE` saat diminta, `APPROVE` / `REJECT` / `CANCEL` saat diputuskan, dan `UPDATE` (refund) atau `DELETE` untuk aksi yang dijalankan.

---

## 3. Outgoing payment (ke penanggung)

Satu pembayaran per peserta placement (`PolicyParticipant`). Peserta dicari lewat `quotationId` milik polis.

| Field | Type | Keterangan |
| --- | --- | --- |
| `policyParticipantId` | `string` | Peserta placement. Satu pembayaran aktif per peserta. |
| `amount` | `decimal` | Jumlah yang harus dibayar, diisi manual. |
| `currency` | `string` | Default mata uang invoice terbaru polis, jika belum ada invoice `IDR`. |
| `status` | `WAITING_PAYMENT \| PARTIAL_PAYMENT \| FULLY_PAID` | Dihitung dari cicilan yang **sudah dibayar** saja. |
| `notes` | `string \| null` | |

Cicilan (`OutgoingInstallment`): `installmentOrder`, `amount`, `dueDate`, `paymentDate`, `proofOfPaymentUrl`, `notes`. Cicilan dengan `paymentDate` berarti **sudah dibayar** (transaksi bank sudah terjadi). Tanpa `paymentDate` cicilan hanya **direncanakan** (jatuh tempo `dueDate`).

### Endpoint

| Method | Endpoint | Permission | Keterangan |
| --- | --- | --- | --- |
| `GET` | `/policies/:policyId/outgoing-payments` | `payment:read` | Semua peserta placement beserta perusahaan, `share`, pembayaran (cicilan, `paid`, `planned`), dan `suggestedAmount`. |
| `POST` | `/policies/:policyId/outgoing-payments` | `payment:create` | Body `{ policyParticipantId, amount, currency?, notes? }`. |
| `PATCH` | `/outgoing-payments/:id` | `payment:update` | `notes` selalu; `amount` dan `currency` hanya selama belum ada cicilan dibayar. |
| `DELETE` | `/outgoing-payments/:id` | `payment:update` | Batalkan pembayaran selama belum ada cicilan dibayar. Cicilan rencana ikut dihapus. |
| `POST` | `/outgoing-payments/:id/installments` | `payment:create` | Body `{ amount, dueDate?, paymentDate?, notes? }`. Minimal salah satu tanggal. |
| `PATCH` | `/outgoing-installments/:id` | `payment:update` | Body `{ amount?, dueDate?, notes? }`. Hanya cicilan rencana. |
| `POST` | `/outgoing-installments/:id/pay` | `payment:update` | Body `{ paymentDate }`. Cicilan rencana menjadi dibayar. |
| `POST` | `/outgoing-installments/:id/proof` | `payment:update` | Unggah bukti. Key S3 `payments/outgoing/{id}/{uuid}{ext}`. |
| `DELETE` | `/outgoing-installments/:id` | `payment:update` | Rencana: langsung soft delete. Sudah dibayar: body JSON `{ reason }` wajib, membuat permintaan `OUTGOING_INSTALLMENT_DELETE`. |

### Aturan

- Sebelum ada transaksi bank, pembayaran ke penanggung boleh diubah atau dibatalkan. Setelah ada cicilan dibayar, `amount` dan `currency` terkunci, pembayaran tidak bisa dibatalkan, cicilan yang sudah dibayar tidak bisa diubah, dan menghapusnya butuh persetujuan Head Finance.
- Maksimal 4 cicilan aktif per pembayaran (`MAX_INSTALLMENTS` dari `src/invoices/installment-schedule.ts`). Nomor urut tidak pernah dipakai ulang (cicilan terhapus ikut dihitung).
- Jumlah semua cicilan aktif (rencana + dibayar) tidak boleh melebihi `amount`. `amount` tidak boleh diturunkan di bawah jumlah itu.
- Status dihitung ulang dari cicilan dibayar: 0 menjadi `WAITING_PAYMENT`, di bawah `amount` menjadi `PARTIAL_PAYMENT`, sama menjadi `FULLY_PAID`. Fungsinya `recomputeOutgoingStatus`.
- Satu polis bisa punya beberapa invoice (satu per kapal). `invoice` di respons list adalah invoice terbaru (untuk kompatibilitas); `invoices` berisi semua invoice aktif `{ _id, invoiceNumber, vesselName, currency, nettPremium }`.
- `suggestedAmount` = `share` x jumlah `nettPremium` semua invoice / 100, dibulatkan 2 desimal, hanya bila semua invoice bermata uang sama. Selain itu `null`. Hanya saran, nominal diisi manual.
- Setiap cicilan di respons list membawa `isPaid`, `isOverdue` (rencana dan `dueDate` sebelum hari ini menurut tanggal Asia/Jakarta), `amountInWords`, dan `pendingApproval`.
- Peserta harus milik quotation polis ini dan belum dihapus. Peserta yang sudah punya pembayaran aktif ditolak (409).
- Log `referenceType: OUTGOING_PAYMENT` dengan `referenceId` id pembayaran.

---

## 4. Berkas

`payment.util.ts` (hitung status, penjumlahan Decimal, nomor kuitansi), `incoming-payments.*`, `outgoing-payments.*`, `payment-approvals.*`, `payments.validation.ts`, `payments.module.ts` (`PaymentsModule`).
