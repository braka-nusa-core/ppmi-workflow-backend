import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../common/services/prisma.service';
import { StorageService } from '../common/services/storage.service';
import { Prisma } from '../generated/prisma/client';
import { IncomingPaymentsService } from './incoming-payments.service';
import { PaymentApprovalsService } from './payment-approvals.service';
import {
  createIncomingPaymentSchema,
  verifyIncomingPaymentSchema,
} from './payments.validation';

const D = (v: string | number) => new Prisma.Decimal(v);

describe('IncomingPaymentsService', () => {
  let service: IncomingPaymentsService;

  const prismaMock = {
    invoice: { findFirst: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    incomingPayment: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    paymentApprovalRequest: { findFirst: vi.fn(), create: vi.fn() },
    user: { findMany: vi.fn() },
    bank: { findFirst: vi.fn() },
    log: { create: vi.fn() },
    $transaction: vi.fn(),
  };
  const storageMock = { upload: vi.fn() };
  const actor = {
    id: 'user-1',
    fullname: 'Finance User',
    role: 'USER' as const,
  };
  const head = {
    id: 'head-1',
    fullname: 'Head Finance',
    role: 'USER' as const,
  };

  const invoice = {
    id: 'inv-1',
    invoiceNumber: '001/11-26/PPMI/FIN/MC',
    status: 'UNPAID',
    balanceDue: D('1000'),
    currency: 'USD',
    requestInvoice: { policy: { insuranceType: { code: 'HM' } } },
  };

  // What the mocked database returns: the PAID payments of the invoice for the
  // balance sums, and the receipt numbers already used for the generator.
  let paid: string[] = [];
  let usedReceipts: string[] = [];
  const paidBefore = (...amounts: string[]) => {
    paid = amounts;
  };

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      providers: [
        IncomingPaymentsService,
        PaymentApprovalsService,
        { provide: PrismaService, useValue: prismaMock },
        { provide: StorageService, useValue: storageMock },
      ],
    }).compile();
    service = module.get(IncomingPaymentsService);

    vi.resetAllMocks();
    paid = [];
    usedReceipts = [];
    prismaMock.$transaction.mockImplementation(async (cb) => cb(prismaMock));
    prismaMock.invoice.findFirst.mockResolvedValue(invoice);
    prismaMock.incomingPayment.create.mockResolvedValue({ id: 'pay-1' });
    prismaMock.incomingPayment.findMany.mockImplementation(async (args) =>
      args.where.receiptNumber
        ? usedReceipts.map((receiptNumber) => ({ receiptNumber }))
        : paid.map((a) => ({ amount: D(a) })),
    );
    prismaMock.user.findMany.mockResolvedValue([]);
  });

  const dto = (amount: string, extra: Record<string, unknown> = {}) =>
    createIncomingPaymentSchema.parse({
      paymentDate: '2026-10-24',
      amount,
      ...extra,
    });

  const uniqueViolation = () =>
    Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });

  describe('create', () => {
    it('rejects an unknown invoice', async () => {
      prismaMock.invoice.findFirst.mockResolvedValue(null);
      await expect(service.create('x', dto('10'), actor)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('rejects an invoice that is already paid', async () => {
      prismaMock.invoice.findFirst.mockResolvedValue({
        ...invoice,
        status: 'PAID',
      });
      await expect(service.create('inv-1', dto('10'), actor)).rejects.toThrow(
        'already fully paid',
      );
    });

    it('rejects an amount above the remaining balance', async () => {
      paidBefore('900');
      await expect(
        service.create('inv-1', dto('100.01'), actor),
      ).rejects.toThrow(BadRequestException);
      expect(prismaMock.incomingPayment.create).not.toHaveBeenCalled();
    });

    it('accepts an amount equal to the remaining balance and recomputes', async () => {
      paidBefore('900');
      prismaMock.incomingPayment.create.mockImplementation(async () => {
        paidBefore('900', '100');
        return { id: 'pay-1' };
      });

      await service.create('inv-1', dto('100'), actor);

      const data = prismaMock.incomingPayment.create.mock.calls[0][0].data;
      expect(data.currency).toBe('USD');
      expect(data.status).toBe('PAID');
      expect(data.recordedById).toBe('user-1');
      // Status was recomputed in the same transaction.
      expect(prismaMock.invoice.update).toHaveBeenCalledWith({
        where: { id: 'inv-1' },
        data: { status: 'PAID' },
      });
      expect(prismaMock.log.create.mock.calls[0][0].data.referenceType).toBe(
        'INCOMING_PAYMENT',
      );
    });

    it('generates NNN/{TYPE}-PPMI/{ROMAN}/{YYYY} from the payment date', async () => {
      await service.create('inv-1', dto('10'), actor);

      expect(prismaMock.incomingPayment.findMany).toHaveBeenCalledWith({
        // No deletedAt filter: deleted payments keep their number.
        where: { receiptNumber: { endsWith: '/HM-PPMI/X/2026' } },
        select: { receiptNumber: true },
      });
      expect(
        prismaMock.incomingPayment.create.mock.calls[0][0].data.receiptNumber,
      ).toBe('001/HM-PPMI/X/2026');
    });

    it('continues the monthly sequence of the insurance type', async () => {
      usedReceipts = ['047/CARGO-PPMI/XII/2026', '012/CARGO-PPMI/XII/2026'];
      prismaMock.invoice.findFirst.mockResolvedValue({
        ...invoice,
        requestInvoice: { policy: { insuranceType: { code: 'CARGO' } } },
      });
      await service.create(
        'inv-1',
        dto('10', { paymentDate: '2026-12-01' }),
        actor,
      );
      expect(prismaMock.incomingPayment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { receiptNumber: { endsWith: '/CARGO-PPMI/XII/2026' } },
        }),
      );
      expect(
        prismaMock.incomingPayment.create.mock.calls[0][0].data.receiptNumber,
      ).toBe('048/CARGO-PPMI/XII/2026');
    });

    it('retries a generated number that lost a race', async () => {
      prismaMock.incomingPayment.create
        .mockRejectedValueOnce(uniqueViolation())
        .mockResolvedValueOnce({ id: 'pay-1' });

      await expect(service.create('inv-1', dto('10'), actor)).resolves.toEqual({
        id: 'pay-1',
      });
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(2);
    });

    it('gives up after 3 conflicting generated numbers', async () => {
      prismaMock.incomingPayment.create.mockRejectedValue(uniqueViolation());
      await expect(service.create('inv-1', dto('10'), actor)).rejects.toThrow(
        'Receipt number is already used',
      );
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(3);
    });

    it('keeps a number typed by Finance', async () => {
      prismaMock.incomingPayment.findFirst.mockResolvedValue(null);
      await service.create(
        'inv-1',
        dto('10', { receiptNumber: '050/HM-PPMI/X/2026' }),
        actor,
      );
      expect(
        prismaMock.incomingPayment.create.mock.calls[0][0].data.receiptNumber,
      ).toBe('050/HM-PPMI/X/2026');
    });

    it('rejects a typed number that is already used, without retrying', async () => {
      prismaMock.incomingPayment.findFirst.mockResolvedValue({ id: 'other' });
      await expect(
        service.create('inv-1', dto('10', { receiptNumber: 'R-1' }), actor),
      ).rejects.toThrow('Receipt number is already used');
      expect(prismaMock.incomingPayment.findFirst).toHaveBeenCalledWith({
        where: { receiptNumber: 'R-1' },
        select: { id: true },
      });
      expect(prismaMock.$transaction).not.toHaveBeenCalled();

      // A race on the typed number is reported the same way, once.
      prismaMock.incomingPayment.findFirst.mockResolvedValue(null);
      prismaMock.incomingPayment.create.mockRejectedValue(uniqueViolation());
      await expect(
        service.create('inv-1', dto('10', { receiptNumber: 'R-1' }), actor),
      ).rejects.toThrow('Receipt number is already used');
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    });

    it('rejects an unknown bank', async () => {
      prismaMock.bank.findFirst.mockResolvedValue(null);
      await expect(
        service.create('inv-1', dto('10', { bankId: 'nope' }), actor),
      ).rejects.toThrow('Bank not found');
    });
  });

  describe('amount validation', () => {
    it.each(['0', '-5', '10.123', 'abc', ''])('rejects %j', (amount) => {
      expect(
        createIncomingPaymentSchema.safeParse({
          paymentDate: '2026-11-24',
          amount,
        }).success,
      ).toBe(false);
    });

    it('accepts numbers and strings with 2 decimals', () => {
      expect(
        createIncomingPaymentSchema
          .parse({
            paymentDate: '2026-11-24',
            amount: 10.5,
          })
          .amount.toString(),
      ).toBe('10.5');
    });
  });

  describe('update', () => {
    const existing = {
      id: 'pay-1',
      invoiceId: 'inv-1',
      status: 'PAID',
      amount: D('100'),
      paymentDate: new Date('2026-10-24'),
      bankId: 'bank-1',
      receiptNumber: '001/HM-PPMI/X/2026',
      verificationStatus: 'PENDING',
    };

    beforeEach(() => {
      prismaMock.incomingPayment.update.mockResolvedValue({ id: 'pay-1' });
      prismaMock.bank.findFirst.mockResolvedValue({ id: 'bank-1' });
    });

    it('excludes the payment itself from the balance check', async () => {
      prismaMock.incomingPayment.findFirst.mockResolvedValue(existing);

      await service.update('pay-1', { amount: D('1000') }, actor);

      expect(prismaMock.incomingPayment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: { not: 'pay-1' } }),
        }),
      );
      // The payment row is locked before it is read.
      expect(prismaMock.incomingPayment.updateMany).toHaveBeenCalledWith({
        where: { id: 'pay-1' },
        data: { updatedAt: expect.any(Date) },
      });
    });

    it('rejects an amount above the remaining balance', async () => {
      prismaMock.incomingPayment.findFirst.mockResolvedValue(existing);
      paidBefore('500');
      await expect(
        service.update('pay-1', { amount: D('500.01') }, actor),
      ).rejects.toThrow('remaining balance');
    });

    it('does not change the amount of a refunded payment', async () => {
      prismaMock.incomingPayment.findFirst.mockResolvedValue({
        ...existing,
        status: 'REFUNDED',
      });
      await expect(
        service.update('pay-1', { amount: D('1') }, actor),
      ).rejects.toThrow('refunded');
    });

    it.each([
      ['amount', { amount: D('99') }],
      ['paymentDate', { paymentDate: new Date('2026-10-25') }],
      ['bankId', { bankId: 'bank-2' }],
      ['receiptNumber', { receiptNumber: '002/HM-PPMI/X/2026' }],
    ])('locks %s of a VERIFIED payment', async (_, change) => {
      // The receipt number check finds no other payment; the payment is VERIFIED.
      prismaMock.incomingPayment.findFirst.mockImplementation(async (args) =>
        args.where.receiptNumber
          ? null
          : { ...existing, verificationStatus: 'VERIFIED' },
      );
      await expect(
        service.update('pay-1', change as any, actor),
      ).rejects.toThrow('verified payment cannot change');
      expect(prismaMock.incomingPayment.update).not.toHaveBeenCalled();
    });

    it('still lets a VERIFIED payment change notes, or resend the same values', async () => {
      prismaMock.incomingPayment.findFirst.mockResolvedValue({
        ...existing,
        verificationStatus: 'VERIFIED',
      });

      await service.update(
        'pay-1',
        {
          notes: 'reconciled',
          amount: D('100.00'),
          paymentDate: new Date('2026-10-24'),
          bankId: 'bank-1',
        },
        actor,
      );

      const data = prismaMock.incomingPayment.update.mock.calls[0][0].data;
      expect(data.notes).toBe('reconciled');
      expect(data.verificationStatus).toBeUndefined();
    });

    it('puts a REJECTED payment back to PENDING when edited', async () => {
      prismaMock.incomingPayment.findFirst.mockResolvedValue({
        ...existing,
        verificationStatus: 'REJECTED',
      });

      await service.update('pay-1', { notes: 'fixed the date' }, actor);

      expect(prismaMock.incomingPayment.update.mock.calls[0][0].data).toEqual({
        notes: 'fixed the date',
        verificationStatus: 'PENDING',
        verifiedById: null,
        verifiedAt: null,
        verificationNotes: null,
      });
    });

    it('rejects a receipt number used by another payment', async () => {
      prismaMock.incomingPayment.findFirst.mockResolvedValue({ id: 'pay-2' });
      await expect(
        service.update('pay-1', { receiptNumber: 'TAKEN' }, actor),
      ).rejects.toThrow('Receipt number is already used');
      expect(prismaMock.incomingPayment.findFirst).toHaveBeenCalledWith({
        where: { receiptNumber: 'TAKEN', id: { not: 'pay-1' } },
        select: { id: true },
      });
    });
  });

  describe('verify', () => {
    const recorded = {
      id: 'pay-1',
      invoiceId: 'inv-1',
      receiptNumber: '001/HM-PPMI/X/2026',
      recordedById: 'user-1',
      verificationStatus: 'PENDING',
    };

    it('requires notes to reject', () => {
      expect(
        verifyIncomingPaymentSchema.safeParse({ status: 'REJECTED' }).success,
      ).toBe(false);
      expect(
        verifyIncomingPaymentSchema.safeParse({ status: 'VERIFIED' }).success,
      ).toBe(true);
      expect(
        verifyIncomingPaymentSchema.safeParse({ status: 'PAID' }).success,
      ).toBe(false);
    });

    it('verifies a PENDING payment without touching the invoice status', async () => {
      prismaMock.incomingPayment.findFirst.mockResolvedValue({
        ...recorded,
        approvalRequests: [],
      });
      prismaMock.incomingPayment.updateMany.mockResolvedValue({ count: 1 });

      await service.verify('pay-1', { status: 'VERIFIED' }, head);

      expect(prismaMock.incomingPayment.updateMany).toHaveBeenCalledWith({
        where: { id: 'pay-1', deletedAt: null, verificationStatus: 'PENDING' },
        data: {
          verificationStatus: 'VERIFIED',
          verifiedById: 'head-1',
          verifiedAt: expect.any(Date),
          verificationNotes: null,
        },
      });
      expect(prismaMock.invoice.update).not.toHaveBeenCalled();
      expect(prismaMock.log.create.mock.calls[0][0].data.action).toBe(
        'APPROVE',
      );
    });

    it('rejects with notes and logs REJECT', async () => {
      prismaMock.incomingPayment.findFirst.mockResolvedValue({
        ...recorded,
        approvalRequests: [],
      });
      prismaMock.incomingPayment.updateMany.mockResolvedValue({ count: 1 });

      await service.verify(
        'pay-1',
        { status: 'REJECTED', notes: 'Not in bank statement' },
        head,
      );

      expect(
        prismaMock.incomingPayment.updateMany.mock.calls[0][0].data
          .verificationNotes,
      ).toBe('Not in bank statement');
      expect(prismaMock.log.create.mock.calls[0][0].data.action).toBe('REJECT');
    });

    it('refuses a payment that is not waiting for verification', async () => {
      prismaMock.incomingPayment.findFirst.mockResolvedValue(recorded);
      prismaMock.incomingPayment.updateMany.mockResolvedValue({ count: 0 });
      await expect(
        service.verify('pay-1', { status: 'VERIFIED' }, head),
      ).rejects.toThrow('not waiting for verification');
    });

    it('does not let the recorder verify their own payment, unless SUPERADMIN', async () => {
      prismaMock.incomingPayment.findFirst.mockResolvedValue({
        ...recorded,
        approvalRequests: [],
      });
      await expect(
        service.verify('pay-1', { status: 'VERIFIED' }, actor),
      ).rejects.toThrow(ForbiddenException);

      prismaMock.incomingPayment.updateMany.mockResolvedValue({ count: 1 });
      await expect(
        service.verify(
          'pay-1',
          { status: 'VERIFIED' },
          { ...actor, role: 'SUPERADMIN' },
        ),
      ).resolves.toBeDefined();
    });
  });

  describe('refund and delete requests', () => {
    const payment = {
      id: 'pay-1',
      invoiceId: 'inv-1',
      status: 'PAID',
      receiptNumber: '001/HM-PPMI/X/2026',
    };

    beforeEach(() => {
      prismaMock.incomingPayment.findFirst.mockResolvedValue(payment);
      prismaMock.paymentApprovalRequest.findFirst.mockImplementation(
        async (args) =>
          args.include
            ? {
                id: 'req-1',
                action: 'INCOMING_REFUND',
                status: 'PENDING',
                requestedById: 'user-1',
                decidedById: null,
                incomingPayment: {
                  ...payment,
                  amount: D('100'),
                  currency: 'USD',
                  deletedAt: null,
                  invoice: { invoiceNumber: 'INV-1' },
                },
                outgoingInstallment: null,
              }
            : null,
      );
      prismaMock.paymentApprovalRequest.create.mockResolvedValue({
        id: 'req-1',
      });
    });

    it('opens an INCOMING_REFUND request instead of refunding', async () => {
      const result = await service.refund(
        'pay-1',
        { reason: 'Client paid twice' },
        actor,
      );

      expect(prismaMock.paymentApprovalRequest.create).toHaveBeenCalledWith({
        data: {
          action: 'INCOMING_REFUND',
          status: 'PENDING',
          reason: 'Client paid twice',
          requestedById: 'user-1',
          incomingPaymentId: 'pay-1',
        },
      });
      // Nothing about the payment or the invoice changes yet.
      expect(prismaMock.incomingPayment.update).not.toHaveBeenCalled();
      expect(prismaMock.invoice.update).not.toHaveBeenCalled();
      expect(prismaMock.incomingPayment.updateMany).toHaveBeenCalledWith({
        where: { id: 'pay-1' },
        data: { updatedAt: expect.any(Date) },
      });
      expect(result.target).toEqual(
        expect.objectContaining({
          type: 'INCOMING_PAYMENT',
          receiptNumber: '001/HM-PPMI/X/2026',
          invoiceNumber: 'INV-1',
        }),
      );
    });

    it('only refunds a PAID payment', async () => {
      prismaMock.incomingPayment.findFirst.mockResolvedValue({
        ...payment,
        status: 'REFUNDED',
      });
      await expect(
        service.refund('pay-1', { reason: 'x' }, actor),
      ).rejects.toThrow('Only a PAID payment can be refunded');
    });

    it('opens an INCOMING_DELETE request instead of deleting', async () => {
      await service.delete(
        'pay-1',
        { reason: 'Recorded on wrong invoice' },
        actor,
      );

      expect(
        prismaMock.paymentApprovalRequest.create.mock.calls[0][0].data.action,
      ).toBe('INCOMING_DELETE');
      expect(prismaMock.incomingPayment.update).not.toHaveBeenCalled();
    });

    it('allows only one pending request per payment', async () => {
      prismaMock.paymentApprovalRequest.findFirst.mockResolvedValue({
        id: 'req-0',
      });
      await expect(
        service.delete('pay-1', { reason: 'x' }, actor),
      ).rejects.toThrow(ConflictException);
      expect(prismaMock.paymentApprovalRequest.findFirst).toHaveBeenCalledWith({
        where: { incomingPaymentId: 'pay-1', status: 'PENDING' },
        select: { id: true },
      });
    });

    it('rejects an unknown payment', async () => {
      prismaMock.incomingPayment.findFirst.mockResolvedValue(null);
      await expect(service.refund('x', { reason: 'x' }, actor)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('uploadProof', () => {
    it('stores the file under payments/incoming/{id}/', async () => {
      prismaMock.incomingPayment.findFirst.mockResolvedValue({
        id: 'pay-1',
        receiptNumber: 'R1',
        verificationStatus: 'VERIFIED',
      });
      storageMock.upload.mockResolvedValue('https://s3/proof.pdf');
      prismaMock.incomingPayment.update.mockResolvedValue({ id: 'pay-1' });

      await service.uploadProof(
        'pay-1',
        {
          originalname: 'bukti.pdf',
          mimetype: 'application/pdf',
          buffer: Buffer.from('x'),
        } as Express.Multer.File,
        actor,
      );

      expect(storageMock.upload.mock.calls[0][0]).toMatch(
        /^payments\/incoming\/pay-1\/.+\.pdf$/,
      );
      // Allowed on a verified payment, and the verification stays.
      expect(prismaMock.incomingPayment.update).toHaveBeenCalledWith({
        where: { id: 'pay-1' },
        data: { proofOfPaymentUrl: 'https://s3/proof.pdf' },
      });
    });

    it('sends a REJECTED payment back to verification', async () => {
      prismaMock.incomingPayment.findFirst.mockResolvedValue({
        id: 'pay-1',
        receiptNumber: 'R1',
        verificationStatus: 'REJECTED',
      });
      storageMock.upload.mockResolvedValue('https://s3/proof.pdf');

      await service.uploadProof(
        'pay-1',
        {
          originalname: 'bukti.pdf',
          mimetype: 'application/pdf',
          buffer: Buffer.from('x'),
        } as Express.Multer.File,
        actor,
      );

      expect(
        prismaMock.incomingPayment.update.mock.calls[0][0].data
          .verificationStatus,
      ).toBe('PENDING');
    });
  });

  describe('list and detail', () => {
    it('returns the balance summary', async () => {
      prismaMock.incomingPayment.findMany.mockImplementation(async (args) =>
        args.include
          ? [{ id: 'pay-1', approvalRequests: [] }]
          : [{ amount: D('250.5') }],
      );

      const result = await service.list('inv-1');

      expect(result.summary.balanceDue.toString()).toBe('1000');
      expect(result.summary.paid.toString()).toBe('250.5');
      expect(result.summary.remaining.toString()).toBe('749.5');
      expect(result.summary.status).toBe('UNPAID');
    });

    it('shows verification and the pending approval of each payment', async () => {
      const requestedAt = new Date('2026-12-17T03:00:00Z');
      prismaMock.incomingPayment.findMany.mockImplementation(async (args) =>
        args.include
          ? [
              {
                id: 'pay-1',
                amount: D('10'),
                currency: 'USD',
                verificationStatus: 'VERIFIED',
                verifiedById: 'head-1',
                approvalRequests: [
                  {
                    id: 'req-1',
                    action: 'INCOMING_REFUND',
                    reason: 'paid twice',
                    requestedById: 'user-1',
                    createdAt: requestedAt,
                  },
                ],
              },
              { id: 'pay-2', verifiedById: null, approvalRequests: [] },
            ]
          : [],
      );
      prismaMock.user.findMany.mockResolvedValue([
        { id: 'head-1', fullname: 'Head Finance' },
        { id: 'user-1', fullname: 'Finance User' },
      ]);

      const { payments } = await service.list('inv-1');

      expect(payments[0]).not.toHaveProperty('approvalRequests');
      expect(payments[0].verifiedBy).toEqual({
        id: 'head-1',
        fullname: 'Head Finance',
      });
      expect(payments[0].pendingApproval).toEqual({
        id: 'req-1',
        action: 'INCOMING_REFUND',
        reason: 'paid twice',
        requestedById: 'user-1',
        createdAt: requestedAt,
        requestedBy: { id: 'user-1', fullname: 'Finance User' },
      });
      expect(payments[1].pendingApproval).toBeNull();
      expect(payments[1].verifiedBy).toBeNull();
    });

    it('returns 404 for an unknown or deleted payment', async () => {
      prismaMock.incomingPayment.findFirst.mockResolvedValue(null);
      await expect(service.get('x')).rejects.toThrow(NotFoundException);
    });
  });
});
