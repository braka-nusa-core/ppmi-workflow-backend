import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../common/services/prisma.service';
import { StorageService } from '../common/services/storage.service';
import { VoucherDocumentsService } from './voucher-documents.service';

describe('VoucherDocumentsService', () => {
  let service: VoucherDocumentsService;
  const prismaMock = {
    voucher: { findFirst: vi.fn() },
    voucherDocument: { create: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
    log: { create: vi.fn() },
    $transaction: vi.fn(),
  };
  const storageMock = { upload: vi.fn() };
  const actor = { id: 'user-1', fullname: 'Finance User 1' };
  const file = {
    originalname: 'nota toko.jpg',
    mimetype: 'image/jpeg',
    size: 10,
    buffer: Buffer.from('x'),
  } as Express.Multer.File;
  const voucher = (status: string) => ({
    id: 'v-1',
    voucherNumber: '001/PV-PPMI/12/2026',
    status,
  });

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      providers: [
        VoucherDocumentsService,
        { provide: PrismaService, useValue: prismaMock },
        { provide: StorageService, useValue: storageMock },
      ],
    }).compile();
    service = module.get(VoucherDocumentsService);
    vi.clearAllMocks();
    prismaMock.$transaction.mockImplementation(async (cb) => cb(prismaMock));
    prismaMock.voucher.findFirst.mockResolvedValue(voucher('DRAFT'));
  });

  it('uploads under vouchers/{id}/ and stores the attachment', async () => {
    storageMock.upload.mockResolvedValue('https://s3/b/key.jpg');
    prismaMock.voucherDocument.create.mockResolvedValue({ id: 'doc-1' });

    await service.create('v-1', file, actor);

    expect(storageMock.upload.mock.calls[0][0]).toMatch(
      /^vouchers\/v-1\/[0-9a-f-]{36}\.jpg$/,
    );
    expect(prismaMock.voucherDocument.create.mock.calls[0][0].data).toEqual({
      voucherId: 'v-1',
      fileName: 'nota toko.jpg',
      url: 'https://s3/b/key.jpg',
      mimeType: 'image/jpeg',
      createdById: 'user-1',
    });
    expect(prismaMock.log.create.mock.calls[0][0].data).toMatchObject({
      action: 'CREATE',
      referenceType: 'VOUCHER',
      referenceId: 'v-1',
    });
  });

  it.each(['WAITING_APPROVAL', 'APPROVED'])(
    'accepts an attachment on a %s voucher',
    async (status) => {
      prismaMock.voucher.findFirst.mockResolvedValue(voucher(status));
      storageMock.upload.mockResolvedValue('https://s3/b/key.jpg');
      prismaMock.voucherDocument.create.mockResolvedValue({ id: 'doc-1' });

      await expect(service.create('v-1', file, actor)).resolves.toEqual({
        id: 'doc-1',
      });
    },
  );

  it('rejects an unknown or deleted voucher before uploading', async () => {
    prismaMock.voucher.findFirst.mockResolvedValue(null);

    await expect(service.create('x', file, actor)).rejects.toThrow(
      NotFoundException,
    );
    expect(storageMock.upload).not.toHaveBeenCalled();
    expect(prismaMock.voucher.findFirst.mock.calls[0][0].where).toEqual({
      id: 'x',
      deletedAt: null,
    });
  });

  it.each(['DRAFT', 'REJECTED'])(
    'soft deletes an attachment of a %s voucher',
    async (status) => {
      prismaMock.voucher.findFirst.mockResolvedValue(voucher(status));
      prismaMock.voucherDocument.findFirst.mockResolvedValue({
        id: 'doc-1',
        fileName: 'nota.jpg',
      });

      await expect(service.delete('v-1', 'doc-1', actor)).resolves.toEqual({
        id: 'doc-1',
      });
      expect(prismaMock.voucherDocument.update).toHaveBeenCalledWith({
        where: { id: 'doc-1' },
        data: { deletedAt: expect.any(Date) },
      });
      expect(prismaMock.log.create.mock.calls[0][0].data.action).toBe('DELETE');
    },
  );

  it.each(['WAITING_APPROVAL', 'APPROVED'])(
    'keeps the attachments of a %s voucher',
    async (status) => {
      prismaMock.voucher.findFirst.mockResolvedValue(voucher(status));

      await expect(service.delete('v-1', 'doc-1', actor)).rejects.toThrow(
        BadRequestException,
      );
      expect(prismaMock.voucherDocument.update).not.toHaveBeenCalled();
    },
  );

  it('returns 404 for an attachment of another voucher', async () => {
    prismaMock.voucherDocument.findFirst.mockResolvedValue(null);

    await expect(service.delete('v-1', 'doc-9', actor)).rejects.toThrow(
      'Voucher document not found',
    );
    expect(prismaMock.voucherDocument.findFirst.mock.calls[0][0].where).toEqual(
      { id: 'doc-9', voucherId: 'v-1', deletedAt: null },
    );
  });
});
