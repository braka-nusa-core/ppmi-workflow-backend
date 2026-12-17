
-- CreateEnum
CREATE TYPE "PaymentVerificationStatus" AS ENUM ('PENDING', 'VERIFIED', 'REJECTED');

-- CreateEnum
CREATE TYPE "PaymentApprovalAction" AS ENUM ('INCOMING_REFUND', 'INCOMING_DELETE', 'OUTGOING_INSTALLMENT_DELETE');

-- CreateEnum
CREATE TYPE "ApprovalRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "VoucherType" AS ENUM ('PREMIUM_INSURED', 'PREMIUM_INSURANCE', 'GENERAL');

-- CreateEnum
CREATE TYPE "VoucherStatus" AS ENUM ('DRAFT', 'WAITING_APPROVAL', 'APPROVED', 'REJECTED');

-- AlterEnum
ALTER TYPE "LogReferenceType" ADD VALUE 'VOUCHER';

-- DropForeignKey
ALTER TABLE "incoming_payment_installment" DROP CONSTRAINT "incoming_payment_installment_incomingPaymentId_fkey";

-- DropForeignKey
ALTER TABLE "shipment" DROP CONSTRAINT "shipment_invoiceId_fkey";

-- DropIndex
DROP INDEX "shipment_invoiceId_idx";

-- AlterTable
ALTER TABLE "invoice" ADD COLUMN     "vesselId" TEXT,
ADD COLUMN     "vesselName" TEXT;

-- AlterTable
ALTER TABLE "incoming_payment" ADD COLUMN     "verificationNotes" TEXT,
ADD COLUMN     "verificationStatus" "PaymentVerificationStatus" NOT NULL DEFAULT 'PENDING',
ADD COLUMN     "verifiedAt" TIMESTAMP(3),
ADD COLUMN     "verifiedById" TEXT;

-- AlterTable
ALTER TABLE "outgoing_installment" ADD COLUMN     "dueDate" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "shipment_invoice" (
    "shipmentId" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shipment_invoice_pkey" PRIMARY KEY ("shipmentId","invoiceId")
);

-- A shipment may now carry several invoices: keep the invoice of every existing shipment.
INSERT INTO "shipment_invoice" ("shipmentId", "invoiceId", "createdAt")
SELECT "_id", "invoiceId", "createdAt" FROM "shipment" WHERE "invoiceId" IS NOT NULL;

-- AlterTable
ALTER TABLE "shipment" DROP COLUMN "invoiceId",
ADD COLUMN     "receiverAddress" TEXT;

-- DropTable
DROP TABLE "incoming_payment_installment";

-- CreateTable
CREATE TABLE "invoice_installment" (
    "_id" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "installmentOrder" INTEGER NOT NULL,
    "dueDate" TIMESTAMP(3) NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "invoice_installment_pkey" PRIMARY KEY ("_id")
);

-- CreateTable
CREATE TABLE "payment_approval_request" (
    "_id" TEXT NOT NULL,
    "action" "PaymentApprovalAction" NOT NULL,
    "status" "ApprovalRequestStatus" NOT NULL DEFAULT 'PENDING',
    "incomingPaymentId" TEXT,
    "outgoingInstallmentId" TEXT,
    "reason" TEXT NOT NULL,
    "requestedById" TEXT NOT NULL,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decisionNotes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payment_approval_request_pkey" PRIMARY KEY ("_id")
);

-- CreateTable
CREATE TABLE "voucher" (
    "_id" TEXT NOT NULL,
    "voucherNumber" TEXT NOT NULL,
    "type" "VoucherType" NOT NULL,
    "status" "VoucherStatus" NOT NULL DEFAULT 'DRAFT',
    "voucherDate" TIMESTAMP(3) NOT NULL,
    "dueDate" TIMESTAMP(3),
    "currency" TEXT NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,
    "amountInWords" TEXT,
    "description" TEXT,
    "payee" TEXT,
    "bankId" TEXT,
    "bankName" TEXT,
    "bankAccountName" TEXT,
    "bankAccountNumber" TEXT,
    "invoiceId" TEXT,
    "incomingPaymentId" TEXT,
    "outgoingPaymentId" TEXT,
    "outgoingInstallmentId" TEXT,
    "signedByName" TEXT,
    "acknowledgedByName" TEXT,
    "createdById" TEXT,
    "submittedAt" TIMESTAMP(3),
    "approvedById" TEXT,
    "approvedByName" TEXT,
    "approvedAt" TIMESTAMP(3),
    "rejectionNotes" TEXT,
    "paidAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "voucher_pkey" PRIMARY KEY ("_id")
);

-- CreateIndex
CREATE INDEX "invoice_installment_invoiceId_idx" ON "invoice_installment"("invoiceId");

-- CreateIndex
CREATE INDEX "invoice_installment_dueDate_idx" ON "invoice_installment"("dueDate");

-- CreateIndex
CREATE INDEX "invoice_installment_deletedAt_idx" ON "invoice_installment"("deletedAt");

-- CreateIndex
CREATE INDEX "payment_approval_request_status_idx" ON "payment_approval_request"("status");

-- CreateIndex
CREATE INDEX "payment_approval_request_incomingPaymentId_idx" ON "payment_approval_request"("incomingPaymentId");

-- CreateIndex
CREATE INDEX "payment_approval_request_outgoingInstallmentId_idx" ON "payment_approval_request"("outgoingInstallmentId");

-- CreateIndex
CREATE UNIQUE INDEX "voucher_voucherNumber_key" ON "voucher"("voucherNumber");

-- CreateIndex
CREATE INDEX "voucher_type_idx" ON "voucher"("type");

-- CreateIndex
CREATE INDEX "voucher_status_idx" ON "voucher"("status");

-- CreateIndex
CREATE INDEX "voucher_dueDate_idx" ON "voucher"("dueDate");

-- CreateIndex
CREATE INDEX "voucher_invoiceId_idx" ON "voucher"("invoiceId");

-- CreateIndex
CREATE INDEX "voucher_outgoingPaymentId_idx" ON "voucher"("outgoingPaymentId");

-- CreateIndex
CREATE INDEX "voucher_deletedAt_idx" ON "voucher"("deletedAt");

-- CreateIndex
CREATE INDEX "shipment_invoice_invoiceId_idx" ON "shipment_invoice"("invoiceId");

-- CreateIndex
CREATE INDEX "invoice_vesselId_idx" ON "invoice"("vesselId");

-- CreateIndex
CREATE UNIQUE INDEX "incoming_payment_receiptNumber_key" ON "incoming_payment"("receiptNumber");

-- CreateIndex
CREATE INDEX "outgoing_installment_dueDate_idx" ON "outgoing_installment"("dueDate");

-- AddForeignKey
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_vesselId_fkey" FOREIGN KEY ("vesselId") REFERENCES "vessel"("_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoice_installment" ADD CONSTRAINT "invoice_installment_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "invoice"("_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_approval_request" ADD CONSTRAINT "payment_approval_request_incomingPaymentId_fkey" FOREIGN KEY ("incomingPaymentId") REFERENCES "incoming_payment"("_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_approval_request" ADD CONSTRAINT "payment_approval_request_outgoingInstallmentId_fkey" FOREIGN KEY ("outgoingInstallmentId") REFERENCES "outgoing_installment"("_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "voucher" ADD CONSTRAINT "voucher_bankId_fkey" FOREIGN KEY ("bankId") REFERENCES "bank"("_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "voucher" ADD CONSTRAINT "voucher_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "invoice"("_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "voucher" ADD CONSTRAINT "voucher_incomingPaymentId_fkey" FOREIGN KEY ("incomingPaymentId") REFERENCES "incoming_payment"("_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "voucher" ADD CONSTRAINT "voucher_outgoingPaymentId_fkey" FOREIGN KEY ("outgoingPaymentId") REFERENCES "outgoing_payment"("_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "voucher" ADD CONSTRAINT "voucher_outgoingInstallmentId_fkey" FOREIGN KEY ("outgoingInstallmentId") REFERENCES "outgoing_installment"("_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shipment_invoice" ADD CONSTRAINT "shipment_invoice_shipmentId_fkey" FOREIGN KEY ("shipmentId") REFERENCES "shipment"("_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shipment_invoice" ADD CONSTRAINT "shipment_invoice_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "invoice"("_id") ON DELETE RESTRICT ON UPDATE CASCADE;
