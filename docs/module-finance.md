# Finance Module

Modul ini menyajikan data untuk Finance: daftar pembayaran yang jatuh tempo, laporan pembayaran per minggu atau per bulan, dan antrean verifikasi untuk Kepala Finance. Semua endpoint **hanya membaca** data. Pencatatan pembayaran, voucher, dan approval ada di modul Payments dan Vouchers.

**Authentication:** Bearer token. Semua endpoint memakai permission `payment:read`.

**Zona waktu:** semua tanggal kalender (filter `from`/`to`, "hari ini", awal minggu, awal bulan) memakai **Asia/Jakarta** (UTC+7, tanpa daylight saving).

**Uang:** dihitung dengan `Decimal` dan dikirim sebagai string 2 desimal, misalnya `"1500000.00"`. Total selalu dipisah per mata uang dan tidak pernah dikonversi.

Respons dibungkus `{ "success": true, "data": ... }` (lihat [api-response.md](api-response.md)). Contoh di bawah hanya menampilkan isi `data`.

---

## 1. Pembayaran jatuh tempo

`GET /finance/due-payments`

Menggabungkan tiga sumber kewajiban yang belum lunas dan punya tanggal jatuh tempo:

| `kind` | `sourceType` | Sumber | Sisa (`outstanding`) |
| --- | --- | --- | --- |
| `INCOMING` | `INVOICE_INSTALLMENT` | Cicilan invoice (`InvoiceInstallment`, maks. 4) dari invoice yang belum `PAID` dan tidak dihapus. | Pembayaran masuk berstatus `PAID` (tidak dihapus) dialokasikan ke cicilan paling awal lebih dulu. Cicilan yang sudah tertutup penuh tidak tampil. |
| `INCOMING` | `INVOICE` | Invoice tanpa jadwal cicilan yang belum `PAID`, memakai `Invoice.dueDate`. | `balanceDue` dikurangi total pembayaran `PAID`. Invoice tanpa `dueDate` tidak tampil. |
| `OUTGOING` | `OUTGOING_INSTALLMENT` | Cicilan ke asuransi yang masih rencana (`paymentDate` kosong) dan punya `dueDate`. | Seluruh `amount` cicilan. |
| `GENERAL` | `VOUCHER` | Voucher `GENERAL` berstatus `APPROVED`, belum dibayar (`paidAt` kosong), punya `dueDate`. | Seluruh `amount` voucher. |

Hanya baris dengan sisa lebih dari 0 yang dikembalikan. Urutan: `dueDate` naik, lalu `INCOMING`, `OUTGOING`, `GENERAL`.

**Overdue:** tanggal jatuh tempo (kalender Jakarta) sebelum hari ini di Jakarta dan masih ada sisa. Jatuh tempo hari ini belum overdue. `daysOverdue` = jumlah hari lewat, `0` jika belum overdue.

### Query

| Field | Type | Wajib | Aturan |
| --- | --- | --- | --- |
| `from` | `string` | Tidak | Tanggal `YYYY-MM-DD`. Jatuh tempo pada atau setelah tanggal ini. |
| `to` | `string` | Tidak | Tanggal `YYYY-MM-DD`, tidak boleh sebelum `from`. Jatuh tempo pada atau sebelum tanggal ini. |
| `status` | `UPCOMING \| OVERDUE \| ALL` | Tidak | Default `ALL`. `UPCOMING` = jatuh tempo hari ini atau nanti. `OVERDUE` = jatuh tempo sebelum hari ini. |
| `kind` | `INCOMING \| OUTGOING \| GENERAL` | Tidak | Batasi ke satu sumber. |
| `currency` | `string` | Tidak | Kode 3 huruf, huruf kecil diterima (`usd` → `USD`). Pembayaran ke asuransi tanpa mata uang dianggap `IDR`. |
| `page` | `number` | Tidak | Default `1`, minimal `1`. |
| `limit` | `number` | Tidak | Default `50`, `1`–`200`. |

### Respons

| Field | Keterangan |
| --- | --- |
| `items[]` | Baris pada halaman ini (lihat tabel di bawah). |
| `total` | Jumlah semua baris yang cocok (semua halaman). |
| `page`, `limit` | Paging. |
| `today` | Tanggal hari ini di Jakarta, dasar perhitungan overdue. |
| `totals` | Per mata uang: `outstanding` (total sisa), `overdue` (sisa yang sudah overdue), `count`. Menghitung semua baris, bukan hanya halaman ini. |

Field setiap baris:

| Field | Keterangan |
| --- | --- |
| `kind`, `sourceType` | Lihat tabel sumber di atas. |
| `sourceId` | ID cicilan invoice, invoice, cicilan keluar, atau voucher (sesuai `sourceType`). |
| `dueDate` | Tanggal jatuh tempo. |
| `currency` | Mata uang. |
| `amount` | Nilai cicilan/invoice/voucher. |
| `outstanding` | Sisa yang belum dibayar. |
| `isOverdue`, `daysOverdue` | Status overdue. |
| `installmentOrder` | Urutan cicilan, `null` untuk invoice tanpa jadwal dan voucher. |
| `counterparty` | `INCOMING`: `billToName`. `OUTGOING`: nama perusahaan asuransi. `GENERAL`: `payee` voucher. |
| `reference` | `INCOMING`: `{ invoiceId, invoiceNumber, vesselName }`. `OUTGOING`: `{ outgoingPaymentId, policyNumber, insuranceCompanyName, quotationNumber }` (nomor polis dari polis participant, jika kosong dari polis quotation). `GENERAL`: `{ voucherId, voucherNumber, description }`. |

Contoh `GET /finance/due-payments?from=2026-12-01&to=2026-12-31&limit=4` pada 17 Desember 2026:

```json
{
  "items": [
    {
      "kind": "OUTGOING",
      "sourceType": "OUTGOING_INSTALLMENT",
      "sourceId": "cmj2outinst0001",
      "dueDate": "2026-12-15T00:00:00.000Z",
      "currency": "IDR",
      "amount": "25000000.00",
      "outstanding": "25000000.00",
      "installmentOrder": 1,
      "counterparty": "PT Asuransi Maju",
      "reference": {
        "outgoingPaymentId": "cmj2outpay0001",
        "policyNumber": "POL/HM/2026/0091",
        "insuranceCompanyName": "PT Asuransi Maju",
        "quotationNumber": "QS-2026-0123"
      },
      "isOverdue": true,
      "daysOverdue": 2
    },
    {
      "kind": "INCOMING",
      "sourceType": "INVOICE",
      "sourceId": "cmj2invoice0002",
      "dueDate": "2026-12-16T00:00:00.000Z",
      "currency": "USD",
      "amount": "3000.00",
      "outstanding": "2000.00",
      "installmentOrder": null,
      "counterparty": "PT Laut Biru",
      "reference": {
        "invoiceId": "cmj2invoice0002",
        "invoiceNumber": "002/12-26/PPMI/FIN/MC",
        "vesselName": "MV LAUT BIRU"
      },
      "isOverdue": true,
      "daysOverdue": 1
    },
    {
      "kind": "INCOMING",
      "sourceType": "INVOICE_INSTALLMENT",
      "sourceId": "cmj2invinst0002",
      "dueDate": "2026-12-20T00:00:00.000Z",
      "currency": "IDR",
      "amount": "50000000.00",
      "outstanding": "40000000.00",
      "installmentOrder": 2,
      "counterparty": "PT Samudra Jaya",
      "reference": {
        "invoiceId": "cmj2invoice0001",
        "invoiceNumber": "001/12-26/PPMI/FIN/MC",
        "vesselName": "KAIROS JAYA"
      },
      "isOverdue": false,
      "daysOverdue": 0
    },
    {
      "kind": "GENERAL",
      "sourceType": "VOUCHER",
      "sourceId": "cmj2voucher0001",
      "dueDate": "2026-12-25T00:00:00.000Z",
      "currency": "IDR",
      "amount": "7500000.00",
      "outstanding": "7500000.00",
      "installmentOrder": null,
      "counterparty": "Club Sejahtera",
      "reference": {
        "voucherId": "cmj2voucher0001",
        "voucherNumber": "VC/2026/12/0007",
        "description": "Iuran club Desember"
      },
      "isOverdue": false,
      "daysOverdue": 0
    }
  ],
  "total": 4,
  "page": 1,
  "limit": 4,
  "today": "2026-12-17",
  "totals": {
    "IDR": {
      "outstanding": "72500000.00",
      "overdue": "25000000.00",
      "count": 3
    },
    "USD": { "outstanding": "2000.00", "overdue": "2000.00", "count": 1 }
  }
}
```

Jika filter tidak mungkin cocok (misalnya `status=OVERDUE` dengan `from` di masa depan), respons berisi `items: []`, `total: 0`, `totals: {}` tanpa query ke database.

---

## 2. Laporan pembayaran mingguan / bulanan

`GET /finance/reports/payments`

Uang yang benar-benar bergerak dalam rentang tanggal, dikelompokkan per minggu atau per bulan:

| Kelompok | Sumber | Tanggal yang dipakai | Mata uang |
| --- | --- | --- | --- |
| `incoming` | `IncomingPayment` berstatus `PAID`, tidak dihapus, invoicenya tidak dihapus | `paymentDate` | Mata uang pembayaran, jika kosong mata uang invoice |
| `outgoing` | `OutgoingInstallment` yang sudah dibayar (`paymentDate` terisi), tidak dihapus, outgoing payment tidak dihapus | `paymentDate` | Mata uang outgoing payment, jika kosong `IDR` |
| `general` | Voucher `GENERAL`, `OPERATIONAL`, dan `PETTY_CASH` yang tidak dihapus dengan `paidAt` terisi | `paidAt` | Mata uang voucher |

Pembayaran yang di-refund (`REFUNDED`) tidak dihitung di `incoming`.

**Periode:** minggu dimulai **Senin** dan berakhir Minggu; bulan adalah bulan kalender. Periode pertama dan terakhir dipotong sesuai `from` dan `to`. Periode tanpa transaksi tetap ditampilkan dengan objek kosong `{}`, jadi grafik bisa langsung dipakai. Untuk laporan mingguan satu bulan, kirim `from` tanggal 1 dan `to` akhir bulan dengan `groupBy=week`.

### Query

| Field | Type | Wajib | Aturan |
| --- | --- | --- | --- |
| `from` | `string` | Ya | Tanggal `YYYY-MM-DD`. |
| `to` | `string` | Ya | Tanggal `YYYY-MM-DD`, tidak boleh sebelum `from`. Rentang maksimal **366 hari** (dihitung termasuk kedua ujung). |
| `groupBy` | `week \| month` | Tidak | Default `week`. |

### Respons

| Field | Keterangan |
| --- | --- |
| `from`, `to`, `groupBy`, `timezone` | Parameter yang dipakai. `timezone` selalu `Asia/Jakarta`. |
| `periods[]` | `{ periodStart, periodEnd, incoming, outgoing, general }`. Tanggal periode `YYYY-MM-DD` (inklusif). |
| `incoming` / `outgoing` / `general` | Objek per mata uang: `{ "IDR": { "total": "...", "count": n } }`. |
| `totals` | Jumlah seluruh rentang dalam bentuk yang sama: `{ incoming, outgoing, general }`. |

Contoh `GET /finance/reports/payments?from=2026-12-01&to=2026-12-15&groupBy=week`:

```json
{
  "from": "2026-12-01",
  "to": "2026-12-15",
  "groupBy": "week",
  "timezone": "Asia/Jakarta",
  "periods": [
    {
      "periodStart": "2026-12-01",
      "periodEnd": "2026-12-06",
      "incoming": {
        "IDR": { "total": "150000000.00", "count": 3 },
        "USD": { "total": "4500.00", "count": 1 }
      },
      "outgoing": { "IDR": { "total": "60000000.00", "count": 2 } },
      "general": {}
    },
    {
      "periodStart": "2026-12-07",
      "periodEnd": "2026-12-13",
      "incoming": { "IDR": { "total": "25000000.00", "count": 1 } },
      "outgoing": {},
      "general": { "IDR": { "total": "7500000.00", "count": 1 } }
    },
    {
      "periodStart": "2026-12-14",
      "periodEnd": "2026-12-15",
      "incoming": {},
      "outgoing": { "USD": { "total": "1200.00", "count": 1 } },
      "general": {}
    }
  ],
  "totals": {
    "incoming": {
      "IDR": { "total": "175000000.00", "count": 4 },
      "USD": { "total": "4500.00", "count": 1 }
    },
    "outgoing": {
      "IDR": { "total": "60000000.00", "count": 2 },
      "USD": { "total": "1200.00", "count": 1 }
    },
    "general": { "IDR": { "total": "7500000.00", "count": 1 } }
  }
}
```

Contoh per bulan: `GET /finance/reports/payments?from=2026-01-01&to=2026-12-31&groupBy=month` menghasilkan 12 periode.

---

## 3. Antrean verifikasi

`GET /finance/verification-queue`

Semua yang menunggu keputusan Kepala Finance, yang paling lama lebih dulu. **Setiap daftar dibatasi 100 baris** (`limit`); jumlah sebenarnya ada di `counts`. Jika `counts` lebih besar dari 100, selesaikan antrean lama dulu atau buka modul asal untuk daftar lengkap.

| Daftar | Isi | Urutan |
| --- | --- | --- |
| `incomingPayments` | Pembayaran masuk dengan `verificationStatus = PENDING`, tidak dihapus, invoicenya tidak dihapus. | `createdAt` naik |
| `approvalRequests` | `PaymentApprovalRequest` berstatus `PENDING` (`INCOMING_REFUND`, `INCOMING_DELETE`, `OUTGOING_INSTALLMENT_DELETE`). | `createdAt` naik |
| `vouchers` | Voucher berstatus `WAITING_APPROVAL`, tidak dihapus. | `submittedAt`, lalu `createdAt` naik |

Contoh respons:

```json
{
  "incomingPayments": [
    {
      "_id": "cmj2pay0001",
      "invoiceId": "cmj2invoice0001",
      "paymentDate": "2026-12-10T00:00:00.000Z",
      "amount": "10000000.00",
      "currency": "IDR",
      "paymentMethod": "TRANSFER",
      "receiptNumber": "RCPT-20261210-001",
      "proofOfPaymentUrl": "https://bucket.s3.amazonaws.com/payments/incoming/cmj2pay0001/9f1c.pdf",
      "status": "PAID",
      "recordedById": "cmj1user0005",
      "createdAt": "2026-12-10T03:15:22.000Z",
      "invoiceNumber": "001/12-26/PPMI/FIN/MC",
      "billToName": "PT Samudra Jaya"
    }
  ],
  "approvalRequests": [
    {
      "_id": "cmj2req0001",
      "action": "OUTGOING_INSTALLMENT_DELETE",
      "status": "PENDING",
      "reason": "Cicilan tercatat dua kali",
      "requestedById": "cmj1user0005",
      "createdAt": "2026-12-11T02:00:00.000Z",
      "incomingPaymentId": null,
      "outgoingInstallmentId": "cmj2outinst0003",
      "incomingPayment": null,
      "outgoingInstallment": {
        "installmentOrder": 2,
        "amount": "25000000.00",
        "paymentDate": "2026-12-09T00:00:00.000Z",
        "outgoingPaymentId": "cmj2outpay0001",
        "currency": "IDR",
        "insuranceCompanyName": "PT Asuransi Maju"
      }
    },
    {
      "_id": "cmj2req0002",
      "action": "INCOMING_REFUND",
      "status": "PENDING",
      "reason": "Klien membayar lebih",
      "requestedById": "cmj1user0006",
      "createdAt": "2026-12-12T04:30:00.000Z",
      "incomingPaymentId": "cmj2pay0002",
      "outgoingInstallmentId": null,
      "incomingPayment": {
        "receiptNumber": "RCPT-20261208-002",
        "amount": "500.00",
        "currency": "USD",
        "paymentDate": "2026-12-08T00:00:00.000Z",
        "invoiceId": "cmj2invoice0002",
        "invoice": { "invoiceNumber": "002/12-26/PPMI/FIN/MC" }
      },
      "outgoingInstallment": null
    }
  ],
  "vouchers": [
    {
      "_id": "cmj2voucher0002",
      "voucherNumber": "VC/2026/12/0008",
      "type": "GENERAL",
      "status": "WAITING_APPROVAL",
      "voucherDate": "2026-12-14T00:00:00.000Z",
      "dueDate": "2026-12-28T00:00:00.000Z",
      "currency": "IDR",
      "amount": "12000000.00",
      "payee": "CV Bangun Kantor",
      "description": "Renovasi ruang rapat",
      "invoiceId": null,
      "outgoingPaymentId": null,
      "createdById": "cmj1user0007",
      "submittedAt": "2026-12-14T06:00:00.000Z"
    }
  ],
  "counts": { "incomingPayments": 1, "approvalRequests": 2, "vouchers": 1 },
  "limit": 100
}
```

Endpoint ini tidak punya query parameter. Untuk memutuskan (verifikasi, approve, reject), gunakan endpoint di modul Payments dan Vouchers.

---

## 4. Error

| HTTP | Kapan | `error.message` |
| --- | --- | --- |
| `400` | Query tidak valid: format tanggal salah, `from` setelah `to`, rentang laporan lebih dari 366 hari, `status`/`kind`/`groupBy`/`currency` tidak dikenal, `page`/`limit` di luar batas, atau `from`/`to` laporan tidak dikirim. `error.name` = `ZodError`, detail per field di `error.details`. | `Validation failed` |
| `401` | Token tidak ada atau tidak valid. | `Unauthorized` |
| `403` | User tidak punya permission `payment:read`. | `Access denied` |

Contoh detail validasi:

```json
{
  "success": false,
  "error": {
    "name": "ZodError",
    "message": "Validation failed",
    "details": [
      { "field": ["to"], "message": "The range may cover at most 366 days" }
    ]
  }
}
```

Pesan validasi lain: `Must be a date in YYYY-MM-DD format`, `from must not be after to` (field `from`), `currency must be a 3 letter code`.

---

## 5. Catatan

- Pembayaran masuk dihitung lunas berdasarkan `status = PAID`, **tidak** menunggu `verificationStatus = VERIFIED`. Verifikasi adalah pemeriksaan terpisah oleh Kepala Finance.
- Reminder otomatis untuk pembayaran jatuh tempo (`PAYMENT_DUE`) memakai logika sumber yang sama, lihat [module-notifications.md](module-notifications.md).
- Daftar jatuh tempo digabung di memori setelah tiga query terbatas (difilter tanggal, mata uang, dan status di database). Volume invoice terbuka, cicilan keluar terencana, dan voucher umum terbuka dianggap cukup kecil untuk itu.
