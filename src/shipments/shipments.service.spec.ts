import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../common/services/prisma.service';
import { StorageService } from '../common/services/storage.service';
import { buildShipmentChecklist } from './shipments.constants';
import { ShipmentsService } from './shipments.service';
import {
  createShipmentDocumentSchema,
  createShipmentWithInvoicesSchema,
} from './shipments.validation';

describe('ShipmentsService', () => {
  let service: ShipmentsService;

  const prismaMock = {
    shipment: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
      updateMany: vi.fn(),
    },
    shipmentInvoice: {
      createMany: vi.fn(),
      findMany: vi.fn(),
      findUnique: vi.fn(),
      count: vi.fn(),
      delete: vi.fn(),
    },
    shipmentDocument: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    invoice: { findFirst: vi.fn(), findMany: vi.fn() },
    policyParticipant: { findMany: vi.fn() },
    log: { create: vi.fn() },
    $transaction: vi.fn(),
  };
  const storageMock = { upload: vi.fn() };
  const actor = { id: 'user-1', fullname: 'Finance User' };

  const invoice = (id: string, invoiceNumber: string, status = 'PAID') => ({
    id,
    invoiceNumber,
    status,
    vesselName: `MV ${invoiceNumber}`,
  });
  const allDocuments = [
    { id: 'd1', documentType: 'RFI' },
    { id: 'd2', documentType: 'CN_DN' },
    { id: 'd3', documentType: 'POLICY' },
  ];

  // findShipment selects { id, status }; loadDetail includes the relations.
  const mockShipment = (
    status: string,
    invoices = [invoice('inv-1', 'INV-1')],
    documents: { id: string; documentType: string | null }[] = [],
  ) => {
    prismaMock.shipment.findFirst.mockImplementation(async (args) =>
      args.select
        ? { id: 'ship-1', status }
        : {
            id: 'ship-1',
            status,
            invoices: invoices.map((inv) => ({ invoice: inv })),
            documents,
          },
    );
  };

  const completionLink = (
    invoiceNumber: string,
    status = 'PAID',
    policy = { id: 'pol-1', quotationId: 'q-1', policyNumber: 'POL-1' },
  ) => ({
    invoice: { invoiceNumber, status, requestInvoice: { policy } },
  });
  const participant = (name: string, status?: string, quotationId = 'q-1') => ({
    quotationId,
    insuranceCompany: { name },
    outgoingPayments: status ? [{ status }] : [],
  });

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      providers: [
        ShipmentsService,
        { provide: PrismaService, useValue: prismaMock },
        { provide: StorageService, useValue: storageMock },
      ],
    }).compile();
    service = module.get(ShipmentsService);

    vi.resetAllMocks();
    prismaMock.$transaction.mockImplementation(async (cb) => cb(prismaMock));
    prismaMock.shipment.updateMany.mockResolvedValue({ count: 1 });
  });

  describe('list', () => {
    it('filters by status and invoice through the join and hides deleted rows', async () => {
      prismaMock.shipment.findMany.mockResolvedValue([]);
      prismaMock.shipment.count.mockResolvedValue(0);

      await service.list({
        status: 'SHIPPED',
        invoiceId: 'inv-1',
        page: 2,
        limit: 10,
      });

      expect(prismaMock.shipment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            deletedAt: null,
            status: 'SHIPPED',
            invoices: { some: { invoiceId: 'inv-1' } },
          },
          skip: 10,
          take: 10,
        }),
      );
    });

    it('returns all invoices and the first one as invoice', async () => {
      prismaMock.shipment.findMany.mockResolvedValue([
        {
          id: 'ship-1',
          invoices: [
            { invoice: invoice('inv-1', 'INV-1') },
            { invoice: invoice('inv-2', 'INV-2', 'UNPAID') },
          ],
        },
        { id: 'ship-2', invoices: [] },
      ]);
      prismaMock.shipment.count.mockResolvedValue(2);

      const result = await service.list({ page: 1, limit: 50 });

      expect(result.items[0].invoices).toEqual([
        invoice('inv-1', 'INV-1'),
        invoice('inv-2', 'INV-2', 'UNPAID'),
      ]);
      expect(result.items[0].invoice).toEqual({
        id: 'inv-1',
        invoiceNumber: 'INV-1',
      });
      expect(result.items[1].invoice).toBeNull();
    });
  });

  describe('get', () => {
    it('rejects an unknown shipment', async () => {
      prismaMock.shipment.findFirst.mockResolvedValue(null);
      await expect(service.get('x')).rejects.toThrow(NotFoundException);
    });

    it('returns invoices, the first invoice, the checklist and completeness', async () => {
      mockShipment(
        'SHIPPED',
        [invoice('inv-1', 'INV-1'), invoice('inv-2', 'INV-2')],
        [
          { id: 'd1', documentType: 'RFI' },
          { id: 'd2', documentType: 'COVER_NOTE' },
        ],
      );

      const result = await service.get('ship-1');

      expect(result.invoices.map((inv) => inv.id)).toEqual(['inv-1', 'inv-2']);
      expect(result.invoice).toEqual({
        id: 'inv-1',
        invoiceNumber: 'INV-1',
        status: 'PAID',
      });
      expect(result.isDocumentComplete).toBe(false);
      expect(result.checklist).toEqual([
        {
          documentType: 'RFI',
          required: true,
          uploaded: true,
          alternatives: [],
          satisfied: true,
        },
        {
          documentType: 'CN_DN',
          required: true,
          uploaded: false,
          alternatives: [],
          satisfied: false,
        },
        {
          documentType: 'COVER_NOTE',
          required: true,
          uploaded: true,
          alternatives: ['POLICY'],
          satisfied: true,
        },
        {
          documentType: 'POLICY',
          required: true,
          uploaded: false,
          alternatives: ['COVER_NOTE'],
          satisfied: true,
        },
        {
          documentType: 'INVOICE',
          required: false,
          uploaded: false,
          alternatives: [],
          satisfied: true,
        },
        {
          documentType: 'OTHER',
          required: false,
          uploaded: false,
          alternatives: [],
          satisfied: true,
        },
      ]);
    });

    it('is complete with RFI, CN_DN and a policy instead of a cover note', async () => {
      mockShipment('SHIPPED', undefined, allDocuments);
      const result = await service.get('ship-1');
      expect(result.isDocumentComplete).toBe(true);
    });
  });

  describe('buildShipmentChecklist', () => {
    it('lists unmet requirements and reads older free-text types case-insensitively', () => {
      const { missing, checklist } = buildShipmentChecklist([
        'rfi',
        'RESI',
        null,
      ]);
      expect(missing).toEqual(['CN_DN', 'COVER_NOTE or POLICY']);
      expect(checklist.find((c) => c.documentType === 'RFI')?.uploaded).toBe(
        true,
      );
    });
  });

  describe('create', () => {
    it('lists every invoice that does not exist', async () => {
      prismaMock.invoice.findMany.mockResolvedValue([
        { id: 'inv-1', invoiceNumber: 'INV-1' },
      ]);

      await expect(
        service.create({ invoiceIds: ['inv-1', 'x', 'y'] }, actor),
      ).rejects.toThrow('Invoices not found: x, y');
      expect(prismaMock.shipment.create).not.toHaveBeenCalled();
    });

    it('only looks at non-deleted invoices', async () => {
      prismaMock.invoice.findMany.mockResolvedValue([]);
      await service.create({ invoiceIds: ['inv-1'] }, actor).catch(() => null);
      expect(prismaMock.invoice.findMany.mock.calls[0][0].where).toEqual({
        id: { in: ['inv-1'] },
        deletedAt: null,
      });
    });

    it('creates a SHIPPED shipment linked to all invoices and logs it', async () => {
      prismaMock.invoice.findMany.mockResolvedValue([
        { id: 'inv-2', invoiceNumber: 'INV-2' },
        { id: 'inv-1', invoiceNumber: 'INV-1' },
      ]);
      prismaMock.shipment.create.mockResolvedValue({ id: 'ship-1' });
      mockShipment('SHIPPED', [
        invoice('inv-1', 'INV-1'),
        invoice('inv-2', 'INV-2'),
      ]);

      const result = await service.create(
        {
          invoiceIds: ['inv-1', 'inv-2'],
          courier: 'JNE',
          trackingNumber: 'R1',
          receiverAddress: 'Jl. Sudirman 1, Jakarta',
        },
        actor,
      );

      expect(prismaMock.shipment.create.mock.calls[0][0].data).toEqual(
        expect.objectContaining({
          status: 'SHIPPED',
          trackingNumber: 'R1',
          receiverAddress: 'Jl. Sudirman 1, Jakarta',
        }),
      );
      expect(prismaMock.shipmentInvoice.createMany).toHaveBeenCalledWith({
        data: [
          { shipmentId: 'ship-1', invoiceId: 'inv-1' },
          { shipmentId: 'ship-1', invoiceId: 'inv-2' },
        ],
      });
      const log = prismaMock.log.create.mock.calls[0][0].data;
      expect(log.referenceType).toBe('SHIPMENT');
      expect(log.description).toContain('invoices INV-1, INV-2');
      expect(result?.invoices).toHaveLength(2);
      expect(result?.checklist).toHaveLength(6);
    });
  });

  describe('createForInvoice', () => {
    it('rejects an unknown invoice', async () => {
      prismaMock.invoice.findFirst.mockResolvedValue(null);
      await expect(service.createForInvoice('x', {}, actor)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('creates a shipment for the invoice of the path', async () => {
      prismaMock.invoice.findFirst.mockResolvedValue({ id: 'inv-1' });
      prismaMock.invoice.findMany.mockResolvedValue([
        { id: 'inv-1', invoiceNumber: 'INV-1' },
      ]);
      prismaMock.shipment.create.mockResolvedValue({ id: 'ship-1' });
      mockShipment('SHIPPED');

      await service.createForInvoice(
        'inv-1',
        { receiverAddress: 'Surabaya' },
        actor,
      );

      expect(prismaMock.shipmentInvoice.createMany).toHaveBeenCalledWith({
        data: [{ shipmentId: 'ship-1', invoiceId: 'inv-1' }],
      });
      expect(
        prismaMock.shipment.create.mock.calls[0][0].data.receiverAddress,
      ).toBe('Surabaya');
    });
  });

  describe('addInvoices', () => {
    it('refuses a completed shipment', async () => {
      mockShipment('COMPLETED');
      await expect(
        service.addInvoices('ship-1', ['inv-2'], actor),
      ).rejects.toThrow('completed shipment');
    });

    it('lists invoices that do not exist', async () => {
      mockShipment('SHIPPED');
      prismaMock.invoice.findMany.mockResolvedValue([]);
      await expect(
        service.addInvoices('ship-1', ['nope'], actor),
      ).rejects.toThrow('Invoices not found: nope');
    });

    it('skips invoices already linked and logs the added ones', async () => {
      mockShipment('DELIVERED');
      prismaMock.invoice.findMany.mockResolvedValue([
        { id: 'inv-1', invoiceNumber: 'INV-1' },
        { id: 'inv-2', invoiceNumber: 'INV-2' },
      ]);
      prismaMock.shipmentInvoice.findMany.mockResolvedValue([
        { invoiceId: 'inv-1' },
      ]);

      await service.addInvoices('ship-1', ['inv-1', 'inv-2'], actor);

      expect(prismaMock.shipment.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: 'ship-1',
            deletedAt: null,
            status: { not: 'COMPLETED' },
          },
        }),
      );
      expect(prismaMock.shipmentInvoice.createMany).toHaveBeenCalledWith({
        data: [{ shipmentId: 'ship-1', invoiceId: 'inv-2' }],
        skipDuplicates: true,
      });
      expect(prismaMock.log.create.mock.calls[0][0].data.description).toContain(
        'added invoice INV-2',
      );
    });

    it('changes nothing when every invoice is already linked', async () => {
      mockShipment('SHIPPED');
      prismaMock.invoice.findMany.mockResolvedValue([
        { id: 'inv-1', invoiceNumber: 'INV-1' },
      ]);
      prismaMock.shipmentInvoice.findMany.mockResolvedValue([
        { invoiceId: 'inv-1' },
      ]);

      await service.addInvoices('ship-1', ['inv-1'], actor);

      expect(prismaMock.shipmentInvoice.createMany).not.toHaveBeenCalled();
      expect(prismaMock.log.create).not.toHaveBeenCalled();
    });

    it('fails when the shipment was completed meanwhile', async () => {
      mockShipment('DELIVERED');
      prismaMock.invoice.findMany.mockResolvedValue([
        { id: 'inv-2', invoiceNumber: 'INV-2' },
      ]);
      prismaMock.shipment.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.addInvoices('ship-1', ['inv-2'], actor),
      ).rejects.toThrow('completed shipment');
      expect(prismaMock.shipmentInvoice.createMany).not.toHaveBeenCalled();
    });
  });

  describe('removeInvoice', () => {
    it('refuses a completed shipment', async () => {
      mockShipment('COMPLETED');
      await expect(
        service.removeInvoice('ship-1', 'inv-1', actor),
      ).rejects.toThrow('completed shipment');
    });

    it('rejects an invoice that is not in the shipment', async () => {
      mockShipment('SHIPPED');
      prismaMock.shipmentInvoice.findUnique.mockResolvedValue(null);
      await expect(
        service.removeInvoice('ship-1', 'inv-9', actor),
      ).rejects.toThrow(NotFoundException);
    });

    it('refuses to remove the last invoice', async () => {
      mockShipment('SHIPPED');
      prismaMock.shipmentInvoice.findUnique.mockResolvedValue({
        invoice: { invoiceNumber: 'INV-1' },
      });
      prismaMock.shipmentInvoice.count.mockResolvedValue(1);

      await expect(
        service.removeInvoice('ship-1', 'inv-1', actor),
      ).rejects.toThrow('at least one invoice');
      expect(prismaMock.shipmentInvoice.delete).not.toHaveBeenCalled();
    });

    it('deletes the link and logs it', async () => {
      mockShipment('SHIPPED');
      prismaMock.shipmentInvoice.findUnique.mockResolvedValue({
        invoice: { invoiceNumber: 'INV-2' },
      });
      prismaMock.shipmentInvoice.count.mockResolvedValue(2);

      await service.removeInvoice('ship-1', 'inv-2', actor);

      expect(prismaMock.shipmentInvoice.delete).toHaveBeenCalledWith({
        where: {
          shipmentId_invoiceId: { shipmentId: 'ship-1', invoiceId: 'inv-2' },
        },
      });
      const log = prismaMock.log.create.mock.calls[0][0].data;
      expect(log.action).toBe('DELETE');
      expect(log.description).toContain('removed invoice INV-2');
    });
  });

  describe('update', () => {
    it('refuses to change a completed shipment', async () => {
      mockShipment('COMPLETED');
      await expect(
        service.update('ship-1', { notes: 'x' }, actor),
      ).rejects.toThrow('completed');
    });

    it('updates the receiver address and returns the detail', async () => {
      mockShipment('SHIPPED');

      const result = await service.update(
        'ship-1',
        { receiverAddress: 'Jl. Baru 2' },
        actor,
      );

      expect(prismaMock.shipment.updateMany.mock.calls[0][0].data).toEqual({
        receiverAddress: 'Jl. Baru 2',
      });
      expect(result?.invoice?.invoiceNumber).toBe('INV-1');
    });
  });

  describe('deliver', () => {
    const dto = { receivedDate: new Date('2026-11-25'), receiver: 'Budi' };

    it('only delivers a SHIPPED shipment', async () => {
      mockShipment('DELIVERED');
      await expect(service.deliver('ship-1', dto, actor)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('moves SHIPPED to DELIVERED guarded by the previous status', async () => {
      mockShipment('SHIPPED');

      await service.deliver('ship-1', dto, actor);

      expect(prismaMock.shipment.updateMany).toHaveBeenCalledWith({
        where: { id: 'ship-1', status: 'SHIPPED', deletedAt: null },
        data: {
          status: 'DELIVERED',
          receivedDate: dto.receivedDate,
          receiver: 'Budi',
        },
      });
    });

    it('fails when another request changed the status first', async () => {
      mockShipment('SHIPPED');
      prismaMock.shipment.updateMany.mockResolvedValue({ count: 0 });
      await expect(service.deliver('ship-1', dto, actor)).rejects.toThrow(
        'status changed',
      );
    });
  });

  describe('complete', () => {
    const completable = () => {
      mockShipment('DELIVERED', undefined, allDocuments);
      prismaMock.shipmentInvoice.findMany.mockResolvedValue([
        completionLink('INV-1'),
      ]);
      prismaMock.shipmentDocument.findMany.mockResolvedValue(allDocuments);
      prismaMock.policyParticipant.findMany.mockResolvedValue([
        participant('A', 'FULLY_PAID'),
      ]);
    };
    const completionError = async () => {
      const error = await service
        .complete('ship-1', actor)
        .catch((e: BadRequestException) => e);
      expect(error).toBeInstanceOf(BadRequestException);
      expect(prismaMock.log.create).not.toHaveBeenCalled();
      return (error as BadRequestException).message;
    };

    it('requires DELIVERED', async () => {
      mockShipment('SHIPPED');
      await expect(service.complete('ship-1', actor)).rejects.toThrow(
        'delivered shipment',
      );
      expect(prismaMock.shipment.updateMany).not.toHaveBeenCalled();
    });

    it('fails when another request changed the status first', async () => {
      completable();
      prismaMock.shipment.updateMany.mockResolvedValue({ count: 0 });
      await expect(service.complete('ship-1', actor)).rejects.toThrow(
        'status changed',
      );
    });

    it('names every unpaid invoice', async () => {
      completable();
      prismaMock.shipmentInvoice.findMany.mockResolvedValue([
        completionLink('INV-1'),
        completionLink('INV-2', 'PARTIALLY_PAID'),
        completionLink('INV-3', 'UNPAID'),
      ]);

      const message = await completionError();

      expect(message).toContain(
        'invoice INV-2 is not paid (status PARTIALLY_PAID)',
      );
      expect(message).toContain('invoice INV-3 is not paid (status UNPAID)');
      expect(message).not.toContain('INV-1');
    });

    it('names companies without an outgoing payment or not fully paid', async () => {
      completable();
      prismaMock.policyParticipant.findMany.mockResolvedValue([
        participant('Insurer A', 'FULLY_PAID'),
        participant('Insurer B'),
        participant('Insurer C', 'PARTIAL_PAYMENT'),
      ]);

      const message = await completionError();

      expect(message).toContain('no outgoing payment for Insurer B');
      expect(message).toContain('not fully paid for Insurer C');
      expect(message).not.toContain('Insurer A');
    });

    it('checks each distinct policy once and names the policy', async () => {
      completable();
      const pol2 = { id: 'pol-2', quotationId: 'q-2', policyNumber: 'POL-2' };
      prismaMock.shipmentInvoice.findMany.mockResolvedValue([
        completionLink('INV-1'),
        completionLink('INV-2'),
        completionLink('INV-3', 'PAID', pol2),
      ]);
      prismaMock.policyParticipant.findMany.mockResolvedValue([
        participant('A', 'FULLY_PAID', 'q-1'),
        participant('B', 'WAITING_PAYMENT', 'q-2'),
      ]);

      const message = await completionError();

      expect(prismaMock.policyParticipant.findMany).toHaveBeenCalledTimes(1);
      expect(prismaMock.policyParticipant.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { quotationId: { in: ['q-1', 'q-2'] }, deletedAt: null },
          include: expect.objectContaining({
            outgoingPayments: { where: { deletedAt: null } },
          }),
        }),
      );
      expect(message).toContain(
        'outgoing payment not fully paid for B (policy POL-2)',
      );
      expect(message).not.toContain('POL-1');
    });

    it('rejects a policy without placement participants', async () => {
      completable();
      prismaMock.policyParticipant.findMany.mockResolvedValue([]);
      expect(await completionError()).toContain(
        'policy POL-1 has no placement participants',
      );
    });

    it('requires RFI, CN_DN and a cover note or policy', async () => {
      completable();
      prismaMock.shipmentDocument.findMany.mockResolvedValue([
        { documentType: 'RFI' },
        { documentType: 'INVOICE' },
      ]);
      expect(await completionError()).toContain(
        'missing required documents: CN_DN, COVER_NOTE or POLICY',
      );
    });

    it('lists every problem in one message', async () => {
      completable();
      prismaMock.shipmentInvoice.findMany.mockResolvedValue([
        completionLink('INV-1', 'UNPAID'),
      ]);
      prismaMock.policyParticipant.findMany.mockResolvedValue([
        participant('B'),
      ]);
      prismaMock.shipmentDocument.findMany.mockResolvedValue([]);

      const message = await completionError();

      expect(message).toBe(
        'Shipment cannot be completed: invoice INV-1 is not paid (status UNPAID); ' +
          'no outgoing payment for B (policy POL-1); ' +
          'missing required documents: RFI, CN_DN, COVER_NOTE or POLICY',
      );
    });

    it('completes when invoices are PAID, everyone is FULLY_PAID and documents are in', async () => {
      completable();

      const result = await service.complete('ship-1', actor);

      expect(prismaMock.shipment.updateMany).toHaveBeenCalledWith({
        where: { id: 'ship-1', status: 'DELIVERED', deletedAt: null },
        data: { status: 'COMPLETED' },
      });
      expect(prismaMock.log.create.mock.calls[0][0].data.description).toContain(
        'invoice INV-1 as COMPLETED',
      );
      expect(result?.isDocumentComplete).toBe(true);
    });
  });

  describe('documents', () => {
    const file = {
      originalname: 'rfi.pdf',
      mimetype: 'application/pdf',
      buffer: Buffer.from('x'),
    } as Express.Multer.File;

    it('uploads under shipments/{id}/', async () => {
      mockShipment('SHIPPED');
      storageMock.upload.mockResolvedValue('https://s3/rfi.pdf');
      prismaMock.shipmentDocument.create.mockResolvedValue({ id: 'd1' });

      await service.addDocument('ship-1', { documentType: 'RFI' }, file, actor);

      expect(storageMock.upload.mock.calls[0][0]).toMatch(
        /^shipments\/ship-1\/.+\.pdf$/,
      );
      expect(prismaMock.shipmentDocument.create.mock.calls[0][0].data).toEqual({
        shipmentId: 'ship-1',
        documentType: 'RFI',
        fileName: 'rfi.pdf',
        url: 'https://s3/rfi.pdf',
      });
    });

    it('refuses an upload to a completed shipment before storing the file', async () => {
      mockShipment('COMPLETED');
      await expect(
        service.addDocument('ship-1', { documentType: 'RFI' }, file, actor),
      ).rejects.toThrow('completed shipment');
      expect(storageMock.upload).not.toHaveBeenCalled();
    });

    it('refuses the upload when the shipment was completed meanwhile', async () => {
      mockShipment('DELIVERED');
      storageMock.upload.mockResolvedValue('https://s3/rfi.pdf');
      prismaMock.shipment.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.addDocument('ship-1', { documentType: 'RFI' }, file, actor),
      ).rejects.toThrow('completed shipment');
      expect(prismaMock.shipmentDocument.create).not.toHaveBeenCalled();
    });

    it('soft deletes a document of the shipment', async () => {
      mockShipment('SHIPPED');
      prismaMock.shipmentDocument.findFirst.mockResolvedValue({
        id: 'd1',
        fileName: 'rfi.pdf',
      });

      await service.deleteDocument('ship-1', 'd1', actor);

      expect(
        prismaMock.shipmentDocument.update.mock.calls[0][0].data.deletedAt,
      ).toBeInstanceOf(Date);
    });

    it('refuses to delete a document of a completed shipment', async () => {
      mockShipment('COMPLETED');
      await expect(
        service.deleteDocument('ship-1', 'd1', actor),
      ).rejects.toThrow('completed shipment');
      expect(prismaMock.shipmentDocument.update).not.toHaveBeenCalled();
    });

    it('rejects an unknown document', async () => {
      mockShipment('SHIPPED');
      prismaMock.shipmentDocument.findFirst.mockResolvedValue(null);
      await expect(
        service.deleteDocument('ship-1', 'nope', actor),
      ).rejects.toThrow(NotFoundException);
    });
  });
});

describe('shipments validation', () => {
  it('normalises the document type to upper case', () => {
    expect(
      createShipmentDocumentSchema.parse({ documentType: 'cn-dn' }),
    ).toEqual({ documentType: 'CN_DN' });
    expect(
      createShipmentDocumentSchema.parse({ documentType: ' cover note ' }),
    ).toEqual({ documentType: 'COVER_NOTE' });
    expect(
      createShipmentDocumentSchema.parse({ documentType: 'policy' }),
    ).toEqual({ documentType: 'POLICY' });
  });

  it('rejects an unknown or empty document type', () => {
    expect(
      createShipmentDocumentSchema.safeParse({ documentType: 'RESI' }).success,
    ).toBe(false);
    expect(
      createShipmentDocumentSchema.safeParse({ documentType: '' }).success,
    ).toBe(false);
  });

  it('needs at least one invoice id and no duplicates', () => {
    expect(
      createShipmentWithInvoicesSchema.safeParse({ invoiceIds: [] }).success,
    ).toBe(false);
    expect(
      createShipmentWithInvoicesSchema.safeParse({ invoiceIds: ['a', 'a'] })
        .success,
    ).toBe(false);
    expect(
      createShipmentWithInvoicesSchema.safeParse({
        invoiceIds: ['a', 'b'],
        receiverAddress: 'Jakarta',
      }).success,
    ).toBe(true);
  });
});
