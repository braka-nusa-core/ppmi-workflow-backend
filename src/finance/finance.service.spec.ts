import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '../generated/prisma/client';
import {
  addDays,
  jakartaDay,
  jakartaDayStart,
  startOfWeek,
} from './finance-dates';
import { FinanceService, VERIFICATION_QUEUE_LIMIT } from './finance.service';
import {
  duePaymentsQuerySchema,
  paymentReportQuerySchema,
} from './finance.validation';

const D = (v: string | number) => new Prisma.Decimal(v);
const day = (value: string) => new Date(`${value}T00:00:00.000Z`);

// 2026-12-17 00:30 in Jakarta, still 2026-12-16 in UTC.
const NOW = new Date('2026-12-16T17:30:00Z');

describe('finance dates', () => {
  it('uses the Jakarta calendar date of an instant', () => {
    expect(jakartaDay(new Date('2026-12-16T16:59:59Z'))).toEqual(
      day('2026-12-16'),
    );
    expect(jakartaDay(new Date('2026-12-16T17:00:00Z'))).toEqual(
      day('2026-12-17'),
    );
    expect(jakartaDayStart(day('2026-12-17')).toISOString()).toBe(
      '2026-12-16T17:00:00.000Z',
    );
  });

  it('starts weeks on Monday', () => {
    expect(startOfWeek(day('2026-12-17'))).toEqual(day('2026-12-14')); // Thu
    expect(startOfWeek(day('2026-12-14'))).toEqual(day('2026-12-14')); // Mon
    expect(startOfWeek(day('2026-12-20'))).toEqual(day('2026-12-14')); // Sun
    expect(addDays(day('2026-12-31'), 1)).toEqual(day('2027-01-01'));
  });
});

describe('finance query validation', () => {
  it('parses due payment filters with defaults', () => {
    const query = duePaymentsQuerySchema.parse({
      from: '2026-12-01',
      currency: 'usd',
    });

    expect(query).toEqual({
      from: day('2026-12-01'),
      status: 'ALL',
      currency: 'USD',
      page: 1,
      limit: 50,
    });
  });

  it('rejects a reversed range and a bad date', () => {
    expect(() =>
      duePaymentsQuerySchema.parse({ from: '2026-12-31', to: '2026-12-01' }),
    ).toThrow('from must not be after to');
    expect(() => duePaymentsQuerySchema.parse({ from: '01-12-2026' })).toThrow(
      'YYYY-MM-DD',
    );
  });

  it('requires from and to for the report and caps it at 366 days', () => {
    expect(() =>
      paymentReportQuerySchema.parse({ from: '2026-01-01' }),
    ).toThrow();
    expect(
      paymentReportQuerySchema.parse({ from: '2024-01-01', to: '2024-12-31' })
        .groupBy,
    ).toBe('week');
    expect(() =>
      paymentReportQuerySchema.parse({ from: '2026-01-01', to: '2027-01-02' }),
    ).toThrow('at most 366 days');
    // 366 days counting both ends is still allowed.
    expect(
      paymentReportQuerySchema.parse({ from: '2026-01-01', to: '2027-01-01' })
        .to,
    ).toEqual(day('2027-01-01'));
  });
});

describe('FinanceService', () => {
  const prismaMock = {
    invoice: { findMany: vi.fn() },
    incomingPayment: { findMany: vi.fn(), groupBy: vi.fn(), count: vi.fn() },
    outgoingInstallment: { findMany: vi.fn() },
    voucher: { findMany: vi.fn(), count: vi.fn() },
    paymentApprovalRequest: { findMany: vi.fn(), count: vi.fn() },
  };
  let service: FinanceService;

  beforeEach(() => {
    vi.resetAllMocks();
    for (const model of Object.values(prismaMock)) {
      model.findMany.mockResolvedValue([]);
    }
    prismaMock.incomingPayment.groupBy.mockResolvedValue([]);
    service = new FinanceService(prismaMock as any);
  });

  describe('duePayments', () => {
    const query = (input: Record<string, string> = {}) =>
      duePaymentsQuerySchema.parse(input);

    const scheduledInvoice = {
      id: 'inv-1',
      invoiceNumber: '001/12-26/PPMI/FIN/MC',
      billToName: 'PT Samudra',
      vesselName: 'KAIROS JAYA',
      currency: 'IDR',
      balanceDue: D('1000'),
      dueDate: day('2026-12-01'),
      installments: [
        {
          id: 'ii-1',
          installmentOrder: 1,
          dueDate: day('2026-12-01'),
          amount: D('500'),
        },
        {
          id: 'ii-2',
          installmentOrder: 2,
          dueDate: day('2026-12-20'),
          amount: D('500'),
        },
      ],
    };
    const unscheduledInvoice = {
      id: 'inv-2',
      invoiceNumber: '002/12-26/PPMI/FIN/MC',
      billToName: 'PT Laut',
      vesselName: null,
      currency: 'USD',
      balanceDue: D('300'),
      dueDate: day('2026-12-16'),
      installments: [],
    };
    const outgoingInstallment = {
      id: 'oi-1',
      installmentOrder: 1,
      amount: D('250'),
      dueDate: day('2026-12-15'),
      outgoingPaymentId: 'op-1',
      outgoingPayment: {
        currency: null,
        policyParticipant: {
          insuranceCompany: { name: 'Asuransi Maju' },
          policy: null,
          quotation: {
            quotationNumber: 'QS-001',
            policy: { policyNumber: 'POL-9' },
          },
        },
      },
    };
    const generalVoucher = {
      id: 'v-1',
      voucherNumber: 'VC-0001',
      dueDate: day('2026-12-25'),
      currency: 'IDR',
      amount: D('75.5'),
      payee: 'Club X',
      description: 'Iuran club',
    };

    const seedAll = () => {
      prismaMock.invoice.findMany.mockResolvedValue([
        scheduledInvoice,
        unscheduledInvoice,
      ]);
      prismaMock.incomingPayment.groupBy.mockResolvedValue([
        { invoiceId: 'inv-1', _sum: { amount: D('600') } },
        { invoiceId: 'inv-2', _sum: { amount: D('100') } },
      ]);
      prismaMock.outgoingInstallment.findMany.mockResolvedValue([
        outgoingInstallment,
      ]);
      prismaMock.voucher.findMany.mockResolvedValue([generalVoucher]);
    };

    it('merges the three sources by due date with Jakarta overdue days', async () => {
      seedAll();

      const result = await service.duePayments(query(), NOW);

      expect(result.today).toBe('2026-12-17');
      expect(
        result.items.map((item) => [
          item.sourceId,
          item.outstanding,
          item.isOverdue,
          item.daysOverdue,
        ]),
      ).toEqual([
        // ii-1 is fully covered by the 600 paid and is left out.
        ['oi-1', '250.00', true, 2],
        ['inv-2', '200.00', true, 1],
        ['ii-2', '400.00', false, 0],
        ['v-1', '75.50', false, 0],
      ]);
      expect(result.items[0]).toMatchObject({
        kind: 'OUTGOING',
        sourceType: 'OUTGOING_INSTALLMENT',
        currency: 'IDR',
        counterparty: 'Asuransi Maju',
        reference: {
          outgoingPaymentId: 'op-1',
          policyNumber: 'POL-9',
          insuranceCompanyName: 'Asuransi Maju',
        },
      });
      expect(result.items[2]).toMatchObject({
        kind: 'INCOMING',
        sourceType: 'INVOICE_INSTALLMENT',
        amount: '500.00',
        installmentOrder: 2,
        counterparty: 'PT Samudra',
        reference: { invoiceId: 'inv-1', vesselName: 'KAIROS JAYA' },
      });
      expect(result.totals).toEqual({
        IDR: { outstanding: '725.50', overdue: '250.00', count: 3 },
        USD: { outstanding: '200.00', overdue: '200.00', count: 1 },
      });
      expect(prismaMock.incomingPayment.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            invoiceId: { in: ['inv-1', 'inv-2'] },
            deletedAt: null,
            status: 'PAID',
          },
        }),
      );
    });

    it('treats a due date of today in Jakarta as not overdue', async () => {
      prismaMock.voucher.findMany.mockResolvedValue([
        { ...generalVoucher, dueDate: day('2026-12-17') },
      ]);

      const result = await service.duePayments(query(), NOW);

      expect(result.items[0]).toMatchObject({
        isOverdue: false,
        daysOverdue: 0,
      });
    });

    it('limits OVERDUE to due dates before the start of today in Jakarta', async () => {
      await service.duePayments(
        query({ status: 'OVERDUE', from: '2026-12-01', to: '2026-12-31' }),
        NOW,
      );

      const range = {
        gte: new Date('2026-11-30T17:00:00Z'),
        lt: new Date('2026-12-16T17:00:00Z'),
      };
      expect(prismaMock.voucher.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            type: 'GENERAL',
            status: 'APPROVED',
            paidAt: null,
            dueDate: { not: null, ...range },
          }),
        }),
      );
      expect(prismaMock.outgoingInstallment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            paymentDate: null,
            dueDate: { not: null, ...range },
          }),
        }),
      );
    });

    it('starts UPCOMING at today in Jakarta', async () => {
      await service.duePayments(query({ status: 'UPCOMING' }), NOW);

      expect(prismaMock.voucher.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            dueDate: { not: null, gte: new Date('2026-12-16T17:00:00Z') },
          }),
        }),
      );
    });

    it('drops schedule rows outside the range in memory', async () => {
      seedAll();

      const result = await service.duePayments(
        query({ from: '2026-12-18', to: '2026-12-31', kind: 'INCOMING' }),
        NOW,
      );

      expect(result.items.map((item) => item.sourceId)).toEqual(['ii-2']);
      expect(prismaMock.outgoingInstallment.findMany).not.toHaveBeenCalled();
      expect(prismaMock.voucher.findMany).not.toHaveBeenCalled();
    });

    it('queries nothing when the status and range cannot overlap', async () => {
      const result = await service.duePayments(
        query({ status: 'OVERDUE', from: '2026-12-20' }),
        NOW,
      );

      expect(result).toMatchObject({ items: [], total: 0, totals: {} });
      expect(prismaMock.invoice.findMany).not.toHaveBeenCalled();
    });

    it('treats outgoing payments without a currency as IDR when filtering', async () => {
      await service.duePayments(
        query({ currency: 'IDR', kind: 'OUTGOING' }),
        NOW,
      );

      expect(prismaMock.outgoingInstallment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            outgoingPayment: {
              deletedAt: null,
              OR: [{ currency: 'IDR' }, { currency: null }],
            },
          }),
        }),
      );
    });

    it('paginates after sorting while totals cover every row', async () => {
      seedAll();

      const result = await service.duePayments(
        query({ page: '2', limit: '3' }),
        NOW,
      );

      expect(result.total).toBe(4);
      expect(result.items.map((item) => item.sourceId)).toEqual(['v-1']);
      expect(result.totals.IDR.count).toBe(3);
    });
  });

  describe('paymentReport', () => {
    const report = (input: Record<string, string>) =>
      service.paymentReport(paymentReportQuerySchema.parse(input));

    it('groups by Monday weeks in Jakarta and cuts the edges to the range', async () => {
      prismaMock.incomingPayment.findMany.mockResolvedValue([
        {
          // Sunday 23:59 in Jakarta: first week.
          paymentDate: new Date('2026-12-06T16:59:00Z'),
          amount: D('100'),
          currency: 'IDR',
          invoice: { currency: 'IDR' },
        },
        {
          // Monday 00:30 in Jakarta: second week.
          paymentDate: new Date('2026-12-06T17:30:00Z'),
          amount: D('50.25'),
          currency: null,
          invoice: { currency: 'USD' },
        },
      ]);
      prismaMock.outgoingInstallment.findMany.mockResolvedValue([
        {
          paymentDate: day('2026-12-14'),
          amount: D('40'),
          outgoingPayment: { currency: null },
        },
      ]);
      prismaMock.voucher.findMany.mockResolvedValue([
        { paidAt: day('2026-12-08'), amount: D('10'), currency: 'IDR' },
        { paidAt: day('2026-12-09'), amount: D('5'), currency: 'IDR' },
      ]);

      const result = await report({ from: '2026-12-02', to: '2026-12-15' });

      expect(prismaMock.incomingPayment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            deletedAt: null,
            status: 'PAID',
            paymentDate: {
              gte: new Date('2026-12-01T17:00:00Z'),
              lt: new Date('2026-12-15T17:00:00Z'),
            },
            invoice: { deletedAt: null },
          },
        }),
      );
      expect(prismaMock.voucher.findMany.mock.calls[0][0].where.type).toEqual({
        in: ['GENERAL', 'OPERATIONAL', 'PETTY_CASH'],
      });
      expect(result).toMatchObject({
        from: '2026-12-02',
        to: '2026-12-15',
        groupBy: 'week',
        timezone: 'Asia/Jakarta',
      });
      expect(result.periods).toEqual([
        {
          periodStart: '2026-12-02',
          periodEnd: '2026-12-06',
          incoming: { IDR: { total: '100.00', count: 1 } },
          outgoing: {},
          general: {},
        },
        {
          periodStart: '2026-12-07',
          periodEnd: '2026-12-13',
          incoming: { USD: { total: '50.25', count: 1 } },
          outgoing: {},
          general: { IDR: { total: '15.00', count: 2 } },
        },
        {
          periodStart: '2026-12-14',
          periodEnd: '2026-12-15',
          incoming: {},
          outgoing: { IDR: { total: '40.00', count: 1 } },
          general: {},
        },
      ]);
      expect(result.totals).toEqual({
        incoming: {
          IDR: { total: '100.00', count: 1 },
          USD: { total: '50.25', count: 1 },
        },
        outgoing: { IDR: { total: '40.00', count: 1 } },
        general: { IDR: { total: '15.00', count: 2 } },
      });
    });

    it('groups by calendar month in Jakarta', async () => {
      prismaMock.incomingPayment.findMany.mockResolvedValue([
        {
          // 1 December 00:00 in Jakarta.
          paymentDate: new Date('2026-11-30T17:00:00Z'),
          amount: D('1'),
          currency: 'IDR',
          invoice: { currency: 'IDR' },
        },
      ]);

      const result = await report({
        from: '2026-11-15',
        to: '2027-01-10',
        groupBy: 'month',
      });

      expect(
        result.periods.map((p) => [p.periodStart, p.periodEnd, p.incoming]),
      ).toEqual([
        ['2026-11-15', '2026-11-30', {}],
        ['2026-12-01', '2026-12-31', { IDR: { total: '1.00', count: 1 } }],
        ['2027-01-01', '2027-01-10', {}],
      ]);
    });
  });

  describe('verificationQueue', () => {
    it('returns capped lists with uncapped counts', async () => {
      prismaMock.incomingPayment.findMany.mockResolvedValue([
        {
          id: 'pay-1',
          invoiceId: 'inv-1',
          paymentDate: day('2026-12-10'),
          amount: D('1000'),
          currency: null,
          paymentMethod: 'TRANSFER',
          receiptNumber: 'RCPT-20261210-001',
          proofOfPaymentUrl: null,
          status: 'PAID',
          recordedById: 'user-1',
          createdAt: day('2026-12-10'),
          invoice: {
            invoiceNumber: '001/12-26/PPMI/FIN/MC',
            billToName: 'PT Samudra',
            currency: 'USD',
          },
        },
      ]);
      prismaMock.paymentApprovalRequest.findMany.mockResolvedValue([
        {
          id: 'req-1',
          action: 'OUTGOING_INSTALLMENT_DELETE',
          status: 'PENDING',
          reason: 'Salah input',
          requestedById: 'user-2',
          createdAt: day('2026-12-11'),
          incomingPaymentId: null,
          outgoingInstallmentId: 'oi-1',
          incomingPayment: null,
          outgoingInstallment: {
            installmentOrder: 2,
            amount: D('300'),
            paymentDate: null,
            outgoingPayment: {
              id: 'op-1',
              currency: 'IDR',
              policyParticipant: {
                insuranceCompany: { name: 'Asuransi Maju' },
              },
            },
          },
        },
      ]);
      prismaMock.voucher.findMany.mockResolvedValue([
        { id: 'v-1', voucherNumber: 'VC-0001', amount: D('12.5') },
      ]);
      prismaMock.incomingPayment.count.mockResolvedValue(130);
      prismaMock.paymentApprovalRequest.count.mockResolvedValue(1);
      prismaMock.voucher.count.mockResolvedValue(1);

      const result = await service.verificationQueue();

      expect(prismaMock.incomingPayment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            deletedAt: null,
            verificationStatus: 'PENDING',
            invoice: { deletedAt: null },
          },
          take: VERIFICATION_QUEUE_LIMIT,
        }),
      );
      expect(prismaMock.voucher.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { deletedAt: null, status: 'WAITING_APPROVAL' },
          take: VERIFICATION_QUEUE_LIMIT,
        }),
      );
      expect(prismaMock.paymentApprovalRequest.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { status: 'PENDING' } }),
      );
      expect(result.incomingPayments[0]).toMatchObject({
        id: 'pay-1',
        amount: '1000.00',
        currency: 'USD',
        invoiceNumber: '001/12-26/PPMI/FIN/MC',
        billToName: 'PT Samudra',
      });
      expect(result.approvalRequests[0].outgoingInstallment).toEqual({
        installmentOrder: 2,
        amount: '300.00',
        paymentDate: null,
        outgoingPaymentId: 'op-1',
        currency: 'IDR',
        insuranceCompanyName: 'Asuransi Maju',
      });
      expect(result.vouchers[0].amount).toBe('12.50');
      expect(result.counts).toEqual({
        incomingPayments: 130,
        approvalRequests: 1,
        vouchers: 1,
      });
    });
  });
});
