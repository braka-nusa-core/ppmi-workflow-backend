import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../common/services/prisma.service';
import { StorageService } from '../common/services/storage.service';
import { Prisma } from '../generated/prisma/client';
import { OutgoingPaymentsService } from './outgoing-payments.service';
import { PaymentApprovalsService } from './payment-approvals.service';
import { createOutgoingInstallmentSchema } from './payments.validation';

const D = (v: string | number) => new Prisma.Decimal(v);

describe('OutgoingPaymentsService', () => {
  let service: OutgoingPaymentsService;

  const prismaMock = {
    policy: { findFirst: vi.fn() },
    invoice: { findMany: vi.fn() },
    policyParticipant: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      updateMany: vi.fn(),
    },
    outgoingPayment: {
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    outgoingInstallment: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    paymentApprovalRequest: { findFirst: vi.fn(), create: vi.fn() },
    user: { findMany: vi.fn() },
    log: { create: vi.fn() },
    $transaction: vi.fn(),
  };
  const storageMock = { upload: vi.fn() };
  const actor = { id: 'user-1', fullname: 'Finance User' };

  const policy = { id: 'pol-1', quotationId: 'q-1', policyNumber: 'P-1' };
  const paymentRow = {
    id: 'out-1',
    amount: D('500'),
    currency: 'USD',
    status: 'WAITING_PAYMENT',
    policyParticipant: { insuranceCompany: { name: 'Insurer A' } },
  };
  const invoiceRow = (
    id: string,
    nettPremium: string | null,
    currency = 'USD',
  ) => ({
    id,
    invoiceNumber: `N-${id}`,
    vesselName: `MV ${id}`,
    currency,
    nettPremium: nettPremium === null ? null : D(nettPremium),
  });

  // Non-deleted installments of out-1 as the mocked database holds them.
  // `paid` filters on paymentDate like the real query does.
  let installments: Array<{
    amount: Prisma.Decimal;
    paymentDate: Date | null;
  }> = [];
  const setInstallments = (...rows: Array<[string, 'paid' | 'planned']>) => {
    installments = rows.map(([amount, state]) => ({
      amount: D(amount),
      paymentDate: state === 'paid' ? new Date('2026-12-01') : null,
    }));
  };
  const matches = (args: any) =>
    installments.filter((i) =>
      args?.where?.paymentDate === null
        ? i.paymentDate === null
        : args?.where?.paymentDate
          ? i.paymentDate !== null
          : true,
    );

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      providers: [
        OutgoingPaymentsService,
        PaymentApprovalsService,
        { provide: PrismaService, useValue: prismaMock },
        { provide: StorageService, useValue: storageMock },
      ],
    }).compile();
    service = module.get(OutgoingPaymentsService);

    vi.resetAllMocks();
    installments = [];
    prismaMock.$transaction.mockImplementation(async (cb) => cb(prismaMock));
    prismaMock.policy.findFirst.mockResolvedValue(policy);
    prismaMock.invoice.findMany.mockResolvedValue([
      invoiceRow('inv-1', '1000'),
    ]);
    prismaMock.outgoingInstallment.findMany.mockImplementation(async (args) =>
      matches(args).map(({ amount }) => ({ amount })),
    );
    prismaMock.outgoingInstallment.count.mockImplementation(
      async (args) => matches(args).length,
    );
    prismaMock.user.findMany.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('list', () => {
    const participant = (share: string, outgoingPayments: any[] = []) => ({
      id: 'pp-1',
      share: D(share),
      insuranceCompany: { id: 'c1', code: 'A', name: 'Insurer A' },
      outgoingPayments,
    });

    it('suggests share x nett premium, rounded to 2 decimals', async () => {
      prismaMock.policyParticipant.findMany.mockResolvedValue([
        participant('33.33'),
      ]);

      const result = await service.list('pol-1');

      expect(prismaMock.policyParticipant.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { quotationId: 'q-1', deletedAt: null },
        }),
      );
      expect(result.participants[0].suggestedAmount?.toString()).toBe('333.3');
      expect(result.participants[0].outgoingPayment).toBeNull();
    });

    it('sums the nett premium of all invoices of the policy (one per vessel)', async () => {
      prismaMock.invoice.findMany.mockResolvedValue([
        invoiceRow('inv-2', '600'),
        invoiceRow('inv-1', '400'),
      ]);
      prismaMock.policyParticipant.findMany.mockResolvedValue([
        participant('25'),
      ]);

      const result = await service.list('pol-1');

      expect(prismaMock.invoice.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            deletedAt: null,
            requestInvoice: { policyId: 'pol-1', deletedAt: null },
          },
          orderBy: { createdAt: 'desc' },
        }),
      );
      // Latest invoice kept for older clients, plus the full list.
      expect(result.invoice?.id).toBe('inv-2');
      expect(result.invoice).not.toHaveProperty('vesselName');
      expect(result.invoices.map((i) => i.id)).toEqual(['inv-2', 'inv-1']);
      expect(result.invoices[0].vesselName).toBe('MV inv-2');
      expect(result.participants[0].suggestedAmount?.toString()).toBe('250');
    });

    it('gives no suggestion when the invoices are in different currencies', async () => {
      prismaMock.invoice.findMany.mockResolvedValue([
        invoiceRow('inv-2', '600', 'IDR'),
        invoiceRow('inv-1', '400', 'USD'),
      ]);
      prismaMock.policyParticipant.findMany.mockResolvedValue([
        participant('25'),
      ]);

      const result = await service.list('pol-1');
      expect(result.participants[0].suggestedAmount).toBeNull();
    });

    it('returns a null suggestion when the policy has no invoice', async () => {
      prismaMock.invoice.findMany.mockResolvedValue([]);
      prismaMock.policyParticipant.findMany.mockResolvedValue([
        participant('50'),
      ]);

      const result = await service.list('pol-1');
      expect(result.invoice).toBeNull();
      expect(result.invoices).toEqual([]);
      expect(result.participants[0].suggestedAmount).toBeNull();
    });

    it('splits paid and planned, and flags overdue planned installments (Jakarta date)', async () => {
      // 17 Dec 2026 01:00 in Jakarta is still 16 Dec in UTC.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-16T18:00:00Z'));
      prismaMock.user.findMany.mockResolvedValue([
        { id: 'user-1', fullname: 'Finance User' },
      ]);
      prismaMock.policyParticipant.findMany.mockResolvedValue([
        participant('50', [
          {
            id: 'out-1',
            amount: D('1000'),
            currency: 'USD',
            installments: [
              {
                id: 'ins-1',
                amount: D('400'),
                dueDate: new Date('2026-11-01'),
                paymentDate: new Date('2026-11-02'),
                approvalRequests: [
                  {
                    id: 'req-1',
                    action: 'OUTGOING_INSTALLMENT_DELETE',
                    reason: 'wrong amount',
                    requestedById: 'user-1',
                    createdAt: new Date('2026-12-10'),
                  },
                ],
              },
              {
                id: 'ins-2',
                amount: D('300'),
                dueDate: new Date('2026-12-16'),
                paymentDate: null,
                approvalRequests: [],
              },
              {
                id: 'ins-3',
                amount: D('300'),
                dueDate: new Date('2026-12-17'),
                paymentDate: null,
                approvalRequests: [],
              },
            ],
          },
        ]),
      ]);

      const result = await service.list('pol-1');
      const payment = result.participants[0].outgoingPayment!;

      expect(payment.paid.toString()).toBe('400');
      expect(payment.planned.toString()).toBe('600');
      expect(
        payment.installments.map((i) => [i.id, i.isPaid, i.isOverdue]),
      ).toEqual([
        ['ins-1', true, false],
        ['ins-2', false, true],
        ['ins-3', false, false],
      ]);
      expect(payment.installments[0]).not.toHaveProperty('approvalRequests');
      expect(payment.installments[0].pendingApproval).toEqual(
        expect.objectContaining({
          id: 'req-1',
          requestedBy: { id: 'user-1', fullname: 'Finance User' },
        }),
      );
      expect(payment.installments[1].pendingApproval).toBeNull();
    });

    it('rejects an unknown policy', async () => {
      prismaMock.policy.findFirst.mockResolvedValue(null);
      await expect(service.list('x')).rejects.toThrow(NotFoundException);
    });
  });

  describe('create', () => {
    const dto = { policyParticipantId: 'pp-1', amount: D('500') };

    it('rejects a participant from another policy', async () => {
      prismaMock.policyParticipant.findFirst.mockResolvedValue(null);
      await expect(service.create('pol-1', dto, actor)).rejects.toThrow(
        BadRequestException,
      );
      expect(prismaMock.policyParticipant.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'pp-1', quotationId: 'q-1', deletedAt: null },
        }),
      );
    });

    it('allows only one outgoing payment per participant', async () => {
      prismaMock.policyParticipant.findFirst.mockResolvedValue({
        id: 'pp-1',
        insuranceCompany: { name: 'A' },
      });
      prismaMock.outgoingPayment.findFirst.mockResolvedValue({ id: 'out-1' });

      await expect(service.create('pol-1', dto, actor)).rejects.toThrow(
        ConflictException,
      );
      expect(prismaMock.outgoingPayment.create).not.toHaveBeenCalled();
    });

    it('creates WAITING_PAYMENT using the latest invoice currency by default', async () => {
      prismaMock.invoice.findMany.mockResolvedValue([
        invoiceRow('inv-2', '1', 'USD'),
        invoiceRow('inv-1', '1', 'IDR'),
      ]);
      prismaMock.policyParticipant.findFirst.mockResolvedValue({
        id: 'pp-1',
        insuranceCompany: { name: 'A' },
      });
      prismaMock.outgoingPayment.findFirst.mockResolvedValue(null);
      prismaMock.outgoingPayment.create.mockResolvedValue({ id: 'out-1' });

      await service.create('pol-1', dto, actor);

      expect(prismaMock.outgoingPayment.create.mock.calls[0][0].data).toEqual(
        expect.objectContaining({
          status: 'WAITING_PAYMENT',
          currency: 'USD',
          policyParticipantId: 'pp-1',
        }),
      );
      expect(prismaMock.log.create.mock.calls[0][0].data.referenceType).toBe(
        'OUTGOING_PAYMENT',
      );
    });

    it('falls back to IDR without an invoice', async () => {
      prismaMock.invoice.findMany.mockResolvedValue([]);
      prismaMock.policyParticipant.findFirst.mockResolvedValue({
        id: 'pp-1',
        insuranceCompany: { name: 'A' },
      });
      prismaMock.outgoingPayment.findFirst.mockResolvedValue(null);
      prismaMock.outgoingPayment.create.mockResolvedValue({ id: 'out-1' });

      await service.create('pol-1', dto, actor);
      expect(
        prismaMock.outgoingPayment.create.mock.calls[0][0].data.currency,
      ).toBe('IDR');
    });
  });

  describe('update', () => {
    beforeEach(() => {
      prismaMock.outgoingPayment.findFirst.mockResolvedValue(paymentRow);
      prismaMock.outgoingPayment.update.mockResolvedValue({ id: 'out-1' });
    });

    it('locks amount and currency once an installment is paid', async () => {
      setInstallments(['100', 'paid']);

      await expect(
        service.update('out-1', { amount: D('600') }, actor),
      ).rejects.toThrow('after an installment is paid');
      await expect(
        service.update('out-1', { currency: 'IDR' }, actor),
      ).rejects.toThrow('after an installment is paid');
      expect(prismaMock.outgoingPayment.update).not.toHaveBeenCalled();
    });

    it('still changes notes (and accepts unchanged values) after a payment', async () => {
      setInstallments(['100', 'paid']);

      await service.update(
        'out-1',
        { notes: 'wired', amount: D('500.00'), currency: 'USD' },
        actor,
      );

      expect(
        prismaMock.outgoingPayment.update.mock.calls[0][0].data.notes,
      ).toBe('wired');
    });

    it('rejects an amount below the planned and paid installments', async () => {
      setInstallments(['200', 'planned'], ['100', 'planned']);

      await expect(
        service.update('out-1', { amount: D('299.99') }, actor),
      ).rejects.toThrow('already planned or paid');
    });

    it('changes the amount while everything is still planned', async () => {
      setInstallments(['200', 'planned']);
      prismaMock.outgoingPayment.findFirst
        .mockResolvedValueOnce(paymentRow)
        .mockResolvedValueOnce({ id: 'out-1', amount: D('200') });

      const result = await service.update('out-1', { amount: D('200') }, actor);

      expect(prismaMock.outgoingPayment.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { amount: D('200') } }),
      );
      // Planned installments do not count as paid.
      expect(result.status).toBe('WAITING_PAYMENT');
    });
  });

  describe('cancel', () => {
    beforeEach(() => {
      prismaMock.outgoingPayment.findFirst.mockResolvedValue(paymentRow);
    });

    it('soft deletes the payment and its planned installments', async () => {
      setInstallments(['100', 'planned']);
      prismaMock.outgoingInstallment.updateMany.mockResolvedValue({ count: 1 });
      prismaMock.outgoingPayment.updateMany.mockResolvedValue({ count: 1 });

      const result = await service.cancel('out-1', actor);

      expect(prismaMock.outgoingInstallment.updateMany).toHaveBeenCalledWith({
        where: {
          outgoingPaymentId: 'out-1',
          deletedAt: null,
          paymentDate: null,
        },
        data: { deletedAt: expect.any(Date) },
      });
      expect(prismaMock.outgoingPayment.updateMany).toHaveBeenLastCalledWith({
        where: { id: 'out-1', deletedAt: null },
        data: { deletedAt: expect.any(Date) },
      });
      expect(result).toEqual({ id: 'out-1', deletedInstallments: 1 });
      expect(prismaMock.log.create.mock.calls[0][0].data.action).toBe('DELETE');
    });

    it('refuses once an installment is paid', async () => {
      setInstallments(['100', 'paid']);
      await expect(service.cancel('out-1', actor)).rejects.toThrow(
        'cannot be cancelled',
      );
      expect(prismaMock.outgoingInstallment.updateMany).not.toHaveBeenCalled();
    });

    it('rejects an unknown payment', async () => {
      prismaMock.outgoingPayment.findFirst.mockResolvedValue(null);
      await expect(service.cancel('x', actor)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('addInstallment', () => {
    beforeEach(() => {
      prismaMock.outgoingPayment.findFirst.mockResolvedValue(paymentRow);
      prismaMock.outgoingInstallment.create.mockImplementation(
        async ({ data }) => ({ id: 'ins-new', ...data }),
      );
    });

    it('needs a due date or a payment date', () => {
      expect(
        createOutgoingInstallmentSchema.safeParse({ amount: 10 }).success,
      ).toBe(false);
      expect(
        createOutgoingInstallmentSchema.safeParse({
          amount: 10,
          dueDate: '2027-01-10',
        }).success,
      ).toBe(true);
      expect(
        createOutgoingInstallmentSchema.safeParse({
          amount: 10,
          paymentDate: '2026-12-17',
        }).success,
      ).toBe(true);
    });

    it('rejects installments (planned + paid) that exceed the amount', async () => {
      setInstallments(['300', 'paid'], ['100', 'planned']);

      await expect(
        service.addInstallment(
          'out-1',
          { amount: D('100.01'), dueDate: new Date('2027-01-10') },
          actor,
        ),
      ).rejects.toThrow('remaining amount of 100.00');
    });

    it(`allows at most 4 installments`, async () => {
      setInstallments(
        ['10', 'paid'],
        ['10', 'planned'],
        ['10', 'planned'],
        ['10', 'planned'],
      );
      await expect(
        service.addInstallment(
          'out-1',
          { amount: D('1'), dueDate: new Date('2027-01-10') },
          actor,
        ),
      ).rejects.toThrow('at most 4 installments');
      expect(prismaMock.outgoingInstallment.count).toHaveBeenCalledWith({
        where: { outgoingPaymentId: 'out-1', deletedAt: null },
      });
    });

    it('plans an installment without changing the status', async () => {
      prismaMock.outgoingInstallment.findFirst.mockResolvedValue({
        installmentOrder: 2,
      });

      const result = await service.addInstallment(
        'out-1',
        { amount: D('50'), dueDate: new Date('2027-01-10') },
        actor,
      );

      const data = prismaMock.outgoingInstallment.create.mock.calls[0][0].data;
      expect(data.installmentOrder).toBe(3);
      expect(data.dueDate).toEqual(new Date('2027-01-10'));
      expect(data.paymentDate).toBeUndefined();
      expect(result.isPaid).toBe(false);
      expect(prismaMock.outgoingPayment.update).toHaveBeenCalledWith({
        where: { id: 'out-1' },
        data: { status: 'WAITING_PAYMENT' },
      });
    });

    it('records a paid installment and sets PARTIAL_PAYMENT', async () => {
      prismaMock.outgoingInstallment.findFirst.mockResolvedValue(null);
      prismaMock.outgoingInstallment.create.mockImplementation(
        async ({ data }) => {
          setInstallments(['50', 'paid']);
          return { id: 'ins-1', ...data };
        },
      );

      const result = await service.addInstallment(
        'out-1',
        { amount: D('50'), paymentDate: new Date('2026-12-17') },
        actor,
      );

      expect(result.isPaid).toBe(true);
      expect(prismaMock.outgoingPayment.update).toHaveBeenCalledWith({
        where: { id: 'out-1' },
        data: { status: 'PARTIAL_PAYMENT' },
      });
    });

    it('sets FULLY_PAID when the paid installments reach the amount', async () => {
      prismaMock.outgoingInstallment.findFirst.mockResolvedValue(null);
      prismaMock.outgoingInstallment.create.mockImplementation(
        async ({ data }) => {
          setInstallments(['500', 'paid']);
          return { id: 'ins-1', ...data };
        },
      );

      await service.addInstallment(
        'out-1',
        { amount: D('500'), paymentDate: new Date() },
        actor,
      );
      expect(prismaMock.outgoingPayment.update).toHaveBeenCalledWith({
        where: { id: 'out-1' },
        data: { status: 'FULLY_PAID' },
      });
    });
  });

  describe('planned installments', () => {
    const planned = {
      id: 'ins-1',
      outgoingPaymentId: 'out-1',
      installmentOrder: 1,
      amount: D('100'),
      dueDate: new Date('2027-01-10'),
      paymentDate: null,
    };

    beforeEach(() => {
      prismaMock.outgoingPayment.findFirst.mockResolvedValue(paymentRow);
      prismaMock.outgoingInstallment.update.mockImplementation(
        async ({ data }) => ({ ...planned, ...data }),
      );
    });

    it('changes amount and due date of a planned installment', async () => {
      prismaMock.outgoingInstallment.findFirst.mockResolvedValue(planned);
      setInstallments(['300', 'paid']);

      const result = await service.updateInstallment(
        'ins-1',
        { amount: D('200'), dueDate: new Date('2027-02-10') },
        actor,
      );

      // The installment itself is left out of the scheduled sum.
      expect(prismaMock.outgoingInstallment.findMany).toHaveBeenCalledWith({
        where: {
          outgoingPaymentId: 'out-1',
          deletedAt: null,
          id: { not: 'ins-1' },
        },
        select: { amount: true },
      });
      expect(result.amount).toEqual(D('200'));
      expect(result.isPaid).toBe(false);
    });

    it('keeps the total within the payment amount', async () => {
      prismaMock.outgoingInstallment.findFirst.mockResolvedValue(planned);
      setInstallments(['300', 'paid']);
      await expect(
        service.updateInstallment('ins-1', { amount: D('200.01') }, actor),
      ).rejects.toThrow('remaining amount of 200.00');
    });

    it('refuses to change a paid installment', async () => {
      prismaMock.outgoingInstallment.findFirst.mockResolvedValue({
        ...planned,
        paymentDate: new Date('2026-12-01'),
      });
      await expect(
        service.updateInstallment('ins-1', { notes: 'x' }, actor),
      ).rejects.toThrow('A paid installment cannot be changed');
    });

    it('marks a planned installment as paid and recomputes the status', async () => {
      prismaMock.outgoingInstallment.findFirst.mockResolvedValue(planned);
      prismaMock.outgoingInstallment.updateMany.mockImplementation(async () => {
        setInstallments(['100', 'paid']);
        return { count: 1 };
      });

      const result = await service.payInstallment(
        'ins-1',
        { paymentDate: new Date('2026-12-17') },
        actor,
      );

      expect(prismaMock.outgoingInstallment.updateMany).toHaveBeenCalledWith({
        where: { id: 'ins-1', deletedAt: null, paymentDate: null },
        data: { paymentDate: new Date('2026-12-17') },
      });
      expect(result.isPaid).toBe(true);
      expect(prismaMock.outgoingPayment.update).toHaveBeenCalledWith({
        where: { id: 'out-1' },
        data: { status: 'PARTIAL_PAYMENT' },
      });
    });

    it('refuses to pay an installment twice', async () => {
      prismaMock.outgoingInstallment.findFirst.mockResolvedValue(planned);
      prismaMock.outgoingInstallment.updateMany.mockResolvedValue({ count: 0 });
      await expect(
        service.payInstallment('ins-1', { paymentDate: new Date() }, actor),
      ).rejects.toThrow('already paid');
    });

    it('deletes a planned installment at once', async () => {
      prismaMock.outgoingInstallment.findFirst.mockResolvedValue(planned);
      prismaMock.outgoingInstallment.updateMany.mockResolvedValue({ count: 1 });

      const result = await service.deleteInstallment('ins-1', undefined, actor);

      expect(prismaMock.outgoingInstallment.updateMany).toHaveBeenCalledWith({
        where: { id: 'ins-1', deletedAt: null, paymentDate: null },
        data: { deletedAt: expect.any(Date) },
      });
      expect(result).toEqual({
        id: 'ins-1',
        deleted: true,
        approvalRequest: null,
      });
      expect(prismaMock.paymentApprovalRequest.create).not.toHaveBeenCalled();
    });
  });

  describe('deleting a paid installment', () => {
    const paidInstallment = {
      id: 'ins-1',
      outgoingPaymentId: 'out-1',
      installmentOrder: 1,
      amount: D('100'),
      dueDate: null,
      paymentDate: new Date('2026-12-01'),
    };

    beforeEach(() => {
      prismaMock.outgoingInstallment.findFirst.mockResolvedValue(
        paidInstallment,
      );
    });

    it('needs a reason', async () => {
      await expect(
        service.deleteInstallment('ins-1', {}, actor),
      ).rejects.toThrow('reason is required');
    });

    it('opens an approval request instead of deleting', async () => {
      prismaMock.paymentApprovalRequest.findFirst.mockImplementation(
        async (args) =>
          args.include
            ? {
                id: 'req-1',
                action: 'OUTGOING_INSTALLMENT_DELETE',
                status: 'PENDING',
                requestedById: 'user-1',
                decidedById: null,
                incomingPayment: null,
                outgoingInstallment: {
                  ...paidInstallment,
                  deletedAt: null,
                  outgoingPayment: {
                    currency: 'USD',
                    policyParticipant: {
                      insuranceCompany: { name: 'Insurer A' },
                      quotation: {
                        policy: { id: 'pol-1', policyNumber: 'P-1' },
                      },
                    },
                  },
                },
              }
            : null,
      );
      prismaMock.paymentApprovalRequest.create.mockResolvedValue({
        id: 'req-1',
      });

      const result = await service.deleteInstallment(
        'ins-1',
        { reason: 'Double entry' },
        actor,
      );

      expect(prismaMock.paymentApprovalRequest.create).toHaveBeenCalledWith({
        data: {
          action: 'OUTGOING_INSTALLMENT_DELETE',
          status: 'PENDING',
          reason: 'Double entry',
          requestedById: 'user-1',
          outgoingInstallmentId: 'ins-1',
        },
      });
      expect(prismaMock.outgoingInstallment.updateMany).not.toHaveBeenCalled();
      expect(result.deleted).toBe(false);
      expect(result.approvalRequest?.target).toEqual(
        expect.objectContaining({
          type: 'OUTGOING_INSTALLMENT',
          insuranceCompanyName: 'Insurer A',
          policyNumber: 'P-1',
        }),
      );
    });

    it('allows only one pending request per installment', async () => {
      prismaMock.paymentApprovalRequest.findFirst.mockResolvedValue({
        id: 'req-0',
      });
      await expect(
        service.deleteInstallment('ins-1', { reason: 'x' }, actor),
      ).rejects.toThrow(ConflictException);
    });

    it('stores proof under payments/outgoing/{id}/', async () => {
      storageMock.upload.mockResolvedValue('https://s3/p.png');
      prismaMock.outgoingInstallment.update.mockResolvedValue({ id: 'ins-1' });

      await service.uploadInstallmentProof(
        'ins-1',
        {
          originalname: 'p.png',
          mimetype: 'image/png',
          buffer: Buffer.from('x'),
        } as Express.Multer.File,
        actor,
      );

      expect(storageMock.upload.mock.calls[0][0]).toMatch(
        /^payments\/outgoing\/ins-1\/.+\.png$/,
      );
    });
  });
});
