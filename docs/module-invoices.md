# Invoices Module

Modul ini membuat invoice dari Request for Invoice (RFI) yang sudah `READY_FOR_INVOICE`, menghitung angka dan terbilang di server, membuat nomor invoice, menyimpan dokumen invoice, dan mengatur jadwal cicilan invoice. **Satu invoice untuk satu kapal**: quotation dengan beberapa kapal (misalnya fleet P&I) mendapat beberapa invoice dari RFI yang sama. Pratinjau di layar dan pencetakan dikerjakan frontend; backend memberi angka dan kalimat terbilang yang sama persis dengan yang akan disimpan.

Alur:

```
RFI READY_FOR_INVOICE -> GET invoice-draft[?vesselId=] (usulan untuk satu kapal, belum disimpan)
                      -> POST invoices/preview (hitung ulang saat form diubah)
                      -> POST request-invoices/:id/invoices (terbit, status UNPAID)
                      -> ulangi untuk kapal berikutnya (satu invoice per kapal)
Invoice -> PUT / POST generate invoices/:id/installments (jadwal cicilan, maksimal 4)
Incoming payment (modul payments) -> status invoice UNPAID / PARTIALLY_PAID / PAID
```

---

## 1. Contoh invoice

Invoice contoh dari PPMI (Cargo, 20 Juli 2026):

| Bagian | Nilai |
| --- | --- |
| `insuranceTypeLabel` | `CARGO` |
| `invoiceNumber` | `007/07-26/PPMI/FIN/MC` |
| `issueDate` | 20 Juli 2026 |
| `coverName` | `Askrindo` |
| `billToName` / `billToAddress` | `PT. Kertas Nusantara` / alamat klien |
| Baris | `DEWI SAMUDRA XXI`, polis `0306.26.017.2.00005-0/00`, `Tanjung Perak` ke `Mangkajang, Kabupaten Berau - Kalimantan Timur`, `As Per List`, 13 Juli 2026 sampai 13 Agustus 2026, TSI 28.633.463.500,00, rate 0,15% (disimpan `0.15`), total 42.950.195,25 |
| Gross Premium | 42.950.195,25 |
| Discount | - (0) |
| Nett Premium (A-B) | 42.950.195,25 |
| Stamp Duty + Policy Cost | 150.000,00 |
| Balance Due | 43.100.195,25 |
| Terbilang | `Forty-three million one hundred thousand one hundred ninety-five Indonesian Rupiah and twenty-five cents.` |
| Payment | Bank Mandiri Tbk, PT Pandi Proteksi Marine Indonesia, 157.00.44.004449 (IDR), `FULL PAYMENT` |
| Catatan | jatuh tempo 14 hari setelah tanggal invoice |
| Penandatangan | `Julia.SE`, `Head Finance` |

## 2. Perhitungan

Dilakukan di server (`calculateInvoice`), dengan aritmetika desimal, tidak pernah float biner. Angka dari klien selain yang tercantum di bawah diabaikan.

| Angka | Rumus |
| --- | --- |
| `items[].total` | `total` yang dikirim bila ada, jika tidak `round2(sumInsured x rate / 100)`. Tanpa `sumInsured` dan `rate`, total kosong dan dihitung 0. |
| `grossPremium` | Jumlah `total` semua baris. |
| `discount` | Dari body, default `0`. |
| `nettPremium` | `grossPremium - discount`. Ditolak (`400`) bila negatif. |
| `stampDutyPolicyCost` | Dari body, default `0`. |
| `balanceDue` | `nettPremium + stampDutyPolicyCost`. |
| `amountInWords` | Terbilang `balanceDue` sesuai mata uang. |

Pembulatan 2 desimal, setengah naik (half up). `rate` adalah persen: `0.15` berarti 0,15%. Nilai uang boleh dikirim sebagai angka atau string, tidak negatif, maksimal 2 desimal (`rate` maksimal 4 desimal). Respons mengirim uang sebagai string 2 desimal, misalnya `"42950195.25"`.

### Terbilang (bahasa Inggris)

Huruf pertama kapital, puluhan-satuan dengan tanda hubung (`forty-three`), tanpa kata `and` di dalam angka, skala `thousand`, `million`, `billion`, `trillion`, lalu nama mata uang, lalu ` and {kata} cents` hanya bila sen lebih dari 0, diakhiri titik.

| Mata uang | Nama | Contoh |
| --- | --- | --- |
| `IDR` | `Indonesian Rupiah` | `Zero Indonesian Rupiah.` |
| `USD` | `US Dollars` (`US Dollar` untuk tepat 1) | `One thousand two hundred fifty US Dollars and fifty cents.` |

Sen bernilai 1 ditulis `cent`.

## 3. Nomor invoice

Format `{NNN}/{MM}-{YY}/PPMI/FIN/{suffix}`, misalnya `007/07-26/PPMI/FIN/MC`.

- `MM-YY` diambil dari `issueDate`.
- `NNN` = 1 + urutan tertinggi di antara semua invoice (termasuk yang sudah dihapus, karena nomor tetap unik) yang nomornya memuat `/{MM}-{YY}/PPMI/FIN/`. Urutan direset tiap bulan untuk semua jenis asuransi. Nomor yang tidak cocok polanya diabaikan. Diisi nol sampai 3 digit.
- `suffix` diambil dari `InvoiceNumberSetting` untuk jenis asuransi quotation. Bila belum diatur, dipakai konstanta `DEFAULT_INVOICE_SUFFIX = 'MC'`. **Arti `MC` belum dikonfirmasi.**
- Nomor hanya usulan: Finance boleh mengubahnya di form, selama unik. Nomor ganda ditolak dengan `400`.
- Bila nomor tidak dikirim, server membuat nomor sendiri. Kalau nomor itu ternyata baru saja dipakai invoice lain yang terbit bersamaan, server mencoba nomor berikutnya (sampai 3 kali).
- Nomor yang dikirim Finance tidak pernah diganti diam-diam: bila sudah terpakai, permintaan ditolak dengan `400`. Usulan nomor di draft bisa basi bila ada invoice lain yang terbit lebih dulu; kosongkan `invoiceNumber` agar server memilih nomor yang masih kosong.

## 4. Endpoint

**Authentication:** Bearer token.

| Method | Endpoint | Permission | Keterangan |
| --- | --- | --- | --- |
| `GET` | `/request-invoices/:requestInvoiceId/invoice-draft` | `invoice:create` | Form invoice terisi otomatis untuk satu kapal. Query opsional `vesselId`. Tidak menyimpan apa pun. |
| `POST` | `/invoices/preview` | `invoice:create` | Body sama dengan create. Mengembalikan baris, total, dan terbilang. Tidak menulis. |
| `POST` | `/request-invoices/:requestInvoiceId/invoices` | `invoice:create` | Menerbitkan invoice, status `UNPAID`. |
| `GET` | `/invoices` | `invoice:read` | Daftar. Filter `status`, `currency`, `q` (nomor mengandung), `requestInvoiceId`, `vesselId`, `page`, `limit`. |
| `GET` | `/invoices/:id` | `invoice:read` | Detail: baris (urut `sortOrder`), dokumen, data polis, ringkasan pembayaran, jadwal cicilan. |
| `PATCH` | `/invoices/:id` | `invoice:update` | Mengubah invoice. |
| `POST` | `/invoices/:id/documents` | `invoice:update` | Upload `file` (multipart) dan `documentType`. |
| `DELETE` | `/invoices/:id/documents/:documentId` | `invoice:update` | Soft delete dokumen. |
| `GET` | `/invoices/:id/installments` | `invoice:read` | Jadwal cicilan beserta yang sudah dibayar dan yang lewat jatuh tempo. |
| `PUT` | `/invoices/:id/installments` | `invoice:update` | Mengganti jadwal cicilan (1-4 baris). |
| `POST` | `/invoices/:id/installments/generate` | `invoice:update` | Mengganti jadwal dengan cicilan bulanan sama rata. |
| `DELETE` | `/invoices/:id/installments` | `invoice:update` | Soft delete jadwal cicilan. |
| `GET` | `/invoice-number-settings` | `invoice:read` | Suffix per jenis asuransi (default `MC`). |
| `PUT` | `/invoice-number-settings/:insuranceTypeId` | `invoice:update` | Body `{ "suffix": "MC" }`. |

`GET /invoices` mengembalikan `{ items, total, page, limit }` (`limit` default 50, maksimal 200).

### 4.1 Draft

Syarat: RFI `READY_FOR_INVOICE`, dan slot kapal yang dipilih (lihat bagian 6) belum punya invoice yang belum dihapus, kalau tidak `400`. Invoice kapal lain di RFI yang sama tidak membuat draft ditolak. Jalur data: RFI, Policy, Quotation (klien, jenis asuransi, cargo, P&I vessel, objek), dan peserta placement lewat `quotationId`.

Query opsional `vesselId`: kapal yang mau dibuatkan invoice. Kapal dipilih begini:

1. Bila `vesselId` dikirim: kapal harus ada di master (`400 Vessel not found`) dan, bila quotation punya kapal yang tertaut ke master, harus salah satunya (`400 Vessel is not part of the quotation of this request for invoice`). Nama diambil dari master.
2. Bila tidak dikirim: kapal pertama di quotation yang tertaut ke master dan belum punya invoice.
3. Bila tidak ada: slot tanpa kapal (`vesselId` `null`), dengan `vesselName` nama kapal pertama quotation yang tidak tertaut ke master (atau `null`).

| Field draft | Sumber |
| --- | --- |
| `invoiceNumber` | Nomor usulan (bagian 3), bulan hari ini (zona Asia/Jakarta). |
| `issueDate` | Hari ini. |
| `paymentTermDays` | `14`. |
| `dueDate` | `issueDate` + 14 hari. |
| `currency` | `quotation.sumInsuredCurrency` bila `IDR`/`USD`, selain itu `IDR`. |
| `insuranceTypeLabel` | Kode jenis asuransi. |
| `billToName`, `billToAddress` | Nama dan alamat klien. |
| `coverName` | Nama perusahaan asuransi peserta `LEADER`. |
| `bankId` | Bank pertama yang belum dihapus dengan mata uang yang sama. |
| `paymentDetail` | `FULL PAYMENT`. |
| `vesselId`, `vesselName` | Kapal terpilih (lihat di atas). |
| `vessels` | Daftar kapal quotation, lihat di bawah. |
| `items[0].description` | `vesselName` kapal terpilih, atau `quotation.interest`. |
| `items[0].policyNumber` | Nomor polis. |
| `items[0].voyageFrom`, `voyageTo` | Dari `CargoQuotation`. |
| `items[0].subjectInterest` | `CargoQuotation.interestInsured`, jika kosong `quotation.interest`. |
| `items[0].sailingStart`, `sailingEnd` | Periode polis, jika kosong `etd` dan `eta` cargo. |
| `items[0].sumInsured`, `rate` | Dari quotation. **Asumsi:** `quotation.rate` sudah berupa persen (misalnya `0.15`), sama dengan `InvoiceItem.rate`. Bila di data ternyata pecahan (`0.0015`), hasil salah dan harus dikoreksi di form. |

Draft juga memuat `grossPremium`, `discount`, `nettPremium`, `stampDutyPolicyCost`, `balanceDue`, dan `amountInWords` hasil hitung.

`vessels` berisi kapal-kapal quotation sesuai urutan quotation: dari `PniQuotation.vessels` untuk P&I, selain itu dari objek quotation (`QuotationObject`). Kapal yang tertaut ke master membawa `vesselId` dan nama master; yang tidak tertaut (atau master-nya sudah dihapus) membawa `vesselId: null` dan nama yang diketik di quotation. Kapal master yang sama hanya muncul sekali. `invoiceId` dan `invoiceNumber` terisi bila kapal itu sudah punya invoice (untuk kapal tanpa tautan: invoice tanpa kapal yang `vesselName`-nya sama, tanpa beda huruf besar kecil).

```json
"vessels": [
  { "vesselId": "cmb1v001", "name": "KAIROS JAYA", "invoiceId": "cmb1i001", "invoiceNumber": "007/07-26/PPMI/FIN/MC" },
  { "vesselId": "cmb1v002", "name": "DEWI SAMUDRA XXI", "invoiceId": null, "invoiceNumber": null }
]
```

**Keterbatasan:** hanya deskripsi baris dan kapal yang mengikuti kapal terpilih. `sumInsured`, `rate`, dan semua angka draft masih dari level quotation (bukan per kapal). Untuk fleet, Finance harus menyesuaikan angka per kapal di form sebelum menerbitkan.

### 4.2 Create

Body `POST /request-invoices/:requestInvoiceId/invoices`:

| Field | Wajib | Keterangan |
| --- | --- | --- |
| `invoiceNumber` | Tidak | Dibuat otomatis bila kosong. |
| `issueDate` | Ya | Tanggal invoice. |
| `dueDate` | Tidak | Bila kosong: `issueDate` + `paymentTermDays`. |
| `paymentTermDays` | Tidak | Default `14`. |
| `currency` | Ya | `IDR` atau `USD`. |
| `insuranceTypeLabel`, `coverName`, `billToAddress` | Tidak | Salinan cetak. |
| `billToName` | Ya | Salinan cetak. |
| `items` | Ya | Minimal satu. Per baris hanya `description` yang wajib: `policyNumber`, `voyageFrom`, `voyageTo`, `subjectInterest`, `sailingStart`, `sailingEnd`, `sumInsured`, `rate`, `total`. |
| `discount`, `stampDutyPolicyCost` | Tidak | Default `0`. |
| `bankId` | Tidak | Bank harus ada. Nama, nama rekening, dan nomor rekening disalin ke invoice. |
| `paymentDetail`, `notes`, `signerName`, `signerTitle` | Tidak | Teks cetak. |
| `vesselId` | Tidak | Kapal di master. Boleh `null` (tanpa kapal). Lihat bagian 6. |
| `vesselName` | Tidak | Teks bebas, hanya dipakai bila tidak ada `vesselId`. Bila ada `vesselId`, nama selalu disalin dari master dan nilai ini diabaikan. |

Aturan: RFI harus `READY_FOR_INVOICE`; satu invoice per kapal per RFI (bagian 6); nomor unik. Kolom lama diisi `subtotal = nettPremium`, `grandTotal = balanceDue`, `ppn` kosong. `issuedById` diisi pengguna yang menerbitkan. Ditulis ke `Log` dengan `referenceType` `INVOICE`.

### 4.3 Detail dan ringkasan pembayaran

`GET /invoices/:id` menambahkan `paymentSummary`:

```json
{
  "balanceDue": "43100195.25",
  "paidAmount": "10000000.00",
  "remaining": "33100195.25"
}
```

`paidAmount` adalah jumlah incoming payment berstatus `PAID` yang belum dihapus.

Respons yang sama membawa `policy` dari polis pada RFI (hanya baca):

```json
{
  "policyNumber": "POL-001",
  "periodStart": "2026-07-20T00:00:00.000Z",
  "periodEnd": "2027-07-20T00:00:00.000Z"
}
```

`periodStart` dan `periodEnd` bernilai `null` bila belum diisi di polis.

`installments` berisi jadwal cicilan yang sudah dihitung pembayarannya (bentuk sama dengan bagian 7), atau `[]` bila belum ada jadwal. `vesselId` dan `vesselName` ikut di detail dan daftar.

### 4.4 Update

Semua field boleh dikirim sebagian. `vesselId` mengganti kapal (aturan sama dengan create, slot dicek dengan mengecualikan invoice ini); `vesselId: null` melepas kapal, `vesselName` lalu diisi dari body atau `null`. `vesselName` saja hanya disimpan bila invoice tidak punya kapal. Bila `items` dikirim, semua baris lama diganti (baris lama di-soft delete). Angka dan terbilang selalu dihitung ulang dari baris dan diskon yang berlaku. `dueDate` dihitung ulang bila `issueDate` atau `paymentTermDays` berubah dan `dueDate` tidak dikirim. Mengganti `bankId` menyalin ulang data bank. **Ditolak (`400`) bila sudah ada incoming payment yang belum dihapus.**

### 4.5 Dokumen

`POST /invoices/:id/documents` adalah multipart dengan `file` (PDF atau gambar, maksimal 50 MB) dan `documentType` (`INVOICE_PDF` atau `VOUCHER`). File disimpan di S3 dengan key `invoices/{invoiceId}/{uuid}{ext}`.

## 5. Status invoice

Invoice terbit dengan status `UNPAID`. `INVOICE_ISSUED` tidak dipakai. Status berikutnya (`PARTIALLY_PAID`, `PAID`) dihitung dari incoming payment di modul payments, bukan di modul ini.

## 6. Satu invoice per kapal

Keputusan PPMI: satu invoice hanya untuk satu kapal, dan "Name of Vessel" di kwitansi diambil dari invoice dan harus sama dengan master kapal.

- `Invoice.vesselId` menaut ke master `Vessel`; `Invoice.vesselName` adalah salinan nama saat invoice dibuat atau diubah.
- Dengan `vesselId`: kapal harus ada di master dan belum dihapus (`400 Vessel not found`). Bila quotation punya kapal yang tertaut ke master (P&I: `PniVessel.vesselId`; H&M dan lainnya: `QuotationObject.vesselId`), `vesselId` harus salah satunya (`400 Vessel is not part of the quotation of this request for invoice`). Quotation tanpa kapal tertaut (misalnya Cargo) menerima kapal master mana pun.
- Dalam satu RFI, di antara invoice yang belum dihapus: paling banyak satu invoice per `vesselId`, dan paling banyak satu invoice tanpa kapal. Pelanggaran ditolak `400` dengan pesan `An invoice already exists for this vessel in this request for invoice ({nomor})` atau `An invoice without a vessel already exists for this request for invoice ({nomor})`.
- Pengecekan dilakukan di dalam transaksi penerbitan setelah baris RFI dikunci, sehingga dua permintaan bersamaan untuk kapal yang sama tidak bisa sama-sama lolos. Percobaan ulang nomor invoice (bagian 3) tetap berjalan.
- Invoice lama (sebelum aturan ini) tidak punya kapal, jadi dianggap menempati slot tanpa kapal.

## 7. Jadwal cicilan

Satu invoice boleh dibayar paling banyak 4 kali (`MAX_INSTALLMENTS`), satu per bulan mulai awal periode polis; tanggal boleh diubah. Jadwal disimpan di `InvoiceInstallment`. Status tiap cicilan tidak disimpan, tetapi dihitung dari incoming payment `PAID` yang belum dihapus: uang yang sudah masuk dipakai untuk cicilan paling awal dulu (`allocateInstallments`).

Respons `GET`, `PUT`, `POST generate`, dan `DELETE` sama bentuknya (contoh: jadwal 4 cicilan, hanya 2 baris pertama ditampilkan):

```json
{
  "invoiceId": "cmb1i001",
  "currency": "IDR",
  "balanceDue": "43100195.25",
  "paidAmount": "15000000.00",
  "scheduledTotal": "43100195.25",
  "isBalanced": true,
  "installments": [
    {
      "_id": "cmb1c001",
      "installmentOrder": 1,
      "dueDate": "2026-07-13T00:00:00.000Z",
      "amount": "10775048.81",
      "notes": null,
      "paidAmount": "10775048.81",
      "outstanding": "0.00",
      "status": "PAID",
      "isOverdue": false
    },
    {
      "_id": "cmb1c002",
      "installmentOrder": 2,
      "dueDate": "2026-08-13T00:00:00.000Z",
      "amount": "10775048.81",
      "notes": null,
      "paidAmount": "4224951.19",
      "outstanding": "6550097.62",
      "status": "PARTIALLY_PAID",
      "isOverdue": true
    }
  ]
}
```

| Field | Arti |
| --- | --- |
| `balanceDue` | `balanceDue` invoice (invoice lama: `grandTotal`). `null` bila keduanya kosong. |
| `paidAmount` | Jumlah incoming payment `PAID` yang belum dihapus. |
| `scheduledTotal` | Jumlah `amount` jadwal yang berlaku. |
| `isBalanced` | `true` bila `scheduledTotal` sama dengan `balanceDue`. |
| `installments[].status` | `PAID`, `PARTIALLY_PAID`, atau `UNPAID`. |
| `installments[].isOverdue` | Belum lunas dan `dueDate` sebelum hari ini (tanggal Asia/Jakarta). |

Uang dikirim sebagai string 2 desimal.

### 7.1 Mengganti jadwal

`PUT /invoices/:id/installments`, body:

```json
{
  "installments": [
    { "dueDate": "2026-07-13", "amount": "21550097.63", "notes": "Cicilan 1" },
    { "dueDate": "2026-08-13", "amount": "21550097.62" }
  ]
}
```

| Field | Wajib | Aturan |
| --- | --- | --- |
| `installments` | Ya | 1 sampai 4 baris. |
| `installments[].dueDate` | Ya | Tanggal. Tidak boleh lebih awal dari baris sebelumnya (boleh sama). |
| `installments[].amount` | Ya | Angka atau string, lebih dari 0, maksimal 2 desimal. |
| `installments[].notes` | Tidak | Teks. |

Jumlah semua `amount` harus **persis** sama dengan `balanceDue` invoice, kalau tidak `400 Installments total {x} must equal the invoice balance due {y}`. Jadwal lama di-soft delete, baris baru diberi `installmentOrder` 1..n sesuai urutan body. Boleh dilakukan walaupun sudah ada pembayaran.

### 7.2 Membuat jadwal bulanan

`POST /invoices/:id/installments/generate`, body `{ "count": 3, "startDate": "2026-07-13" }`.

- `count` wajib, bilangan bulat 1 sampai 4.
- `startDate` opsional. Default `periodStart` polis RFI, bila kosong `issueDate` invoice. Bila semuanya kosong, `400`.
- `balanceDue` dibagi rata (dibulatkan ke bawah 2 desimal), sisa pembulatan masuk ke cicilan terakhir. Jatuh tempo bulanan dari `startDate`; tanggal 31 jatuh ke hari terakhir bulan yang lebih pendek.
- Mengganti jadwal yang ada.

### 7.3 Menghapus jadwal

`DELETE /invoices/:id/installments` men-soft delete semua baris jadwal. Bila tidak ada jadwal, tetap `200` tanpa perubahan.

### 7.4 Aturan umum

- Invoice tidak ada atau sudah dihapus: `404 Invoice not found`.
- Invoice tanpa `balanceDue` (dan tanpa `grandTotal`): `400 Invoice has no balance due, so it cannot be paid in installments` untuk `PUT` dan `generate`.
- Semua perubahan mengunci baris invoice (kunci yang sama dengan incoming payment) dan ditulis ke `Log` dengan `referenceType` `INVOICE`, `action` `UPDATE`.
