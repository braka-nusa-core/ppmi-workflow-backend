-- CreateTable
CREATE TABLE "voucher_document" (
    "_id" TEXT NOT NULL,
    "voucherId" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "mimeType" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "voucher_document_pkey" PRIMARY KEY ("_id")
);

-- CreateIndex
CREATE INDEX "voucher_document_voucherId_idx" ON "voucher_document"("voucherId");

-- CreateIndex
CREATE INDEX "voucher_document_deletedAt_idx" ON "voucher_document"("deletedAt");

-- AddForeignKey
ALTER TABLE "voucher_document" ADD CONSTRAINT "voucher_document_voucherId_fkey" FOREIGN KEY ("voucherId") REFERENCES "voucher"("_id") ON DELETE RESTRICT ON UPDATE CASCADE;

