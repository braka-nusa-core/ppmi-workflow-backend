import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { extname } from 'path';
import { PrismaService } from '../common/services/prisma.service';
import { StorageService } from '../common/services/storage.service';

type Actor = { id: string; fullname: string };

/** Attachments can be removed only while the voucher itself can change. */
const REMOVABLE_STATUSES = ['DRAFT', 'REJECTED'];

export const voucherDocumentSelect = {
  id: true,
  fileName: true,
  url: true,
  mimeType: true,
  createdAt: true,
} as const;

/**
 * Attachments of a voucher, such as a shop receipt or a bank transfer slip.
 * They can be added in any status, so a transfer slip can follow an approved
 * voucher, but removed only in DRAFT or REJECTED, so what the approver saw
 * stays on record.
 */
@Injectable()
export class VoucherDocumentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  async create(voucherId: string, file: Express.Multer.File, actor: Actor) {
    const voucher = await this.findVoucher(voucherId);

    const key = `vouchers/${voucherId}/${randomUUID()}${extname(file.originalname)}`;
    const url = await this.storage.upload(key, file.buffer, file.mimetype);

    return this.prisma.$transaction(async (tx) => {
      const document = await tx.voucherDocument.create({
        data: {
          voucherId,
          fileName: file.originalname,
          url,
          mimeType: file.mimetype,
          createdById: actor.id,
        },
        select: voucherDocumentSelect,
      });

      await tx.log.create({
        data: {
          action: 'CREATE',
          referenceId: voucherId,
          referenceType: 'VOUCHER',
          userId: actor.id,
          description: `${actor.fullname} attached ${file.originalname} to voucher ${voucher.voucherNumber}`,
        },
      });

      return document;
    });
  }

  async delete(voucherId: string, id: string, actor: Actor) {
    const voucher = await this.findVoucher(voucherId);
    if (!REMOVABLE_STATUSES.includes(voucher.status)) {
      throw new BadRequestException(
        'Attachments can only be removed while the voucher is in DRAFT or REJECTED status',
      );
    }

    const document = await this.prisma.voucherDocument.findFirst({
      where: { id, voucherId, deletedAt: null },
      select: { id: true, fileName: true },
    });
    if (!document) throw new NotFoundException('Voucher document not found');

    return this.prisma.$transaction(async (tx) => {
      await tx.voucherDocument.update({
        where: { id },
        data: { deletedAt: new Date() },
      });

      await tx.log.create({
        data: {
          action: 'DELETE',
          referenceId: voucherId,
          referenceType: 'VOUCHER',
          userId: actor.id,
          description: `${actor.fullname} removed ${document.fileName} from voucher ${voucher.voucherNumber}`,
        },
      });

      return { id };
    });
  }

  private async findVoucher(id: string) {
    const voucher = await this.prisma.voucher.findFirst({
      where: { id, deletedAt: null },
      select: { id: true, voucherNumber: true, status: true },
    });
    if (!voucher) throw new NotFoundException('Voucher not found');
    return voucher;
  }
}
