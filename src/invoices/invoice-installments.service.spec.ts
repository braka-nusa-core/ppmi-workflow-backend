import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../common/services/prisma.service';
import { Prisma } from '../generated/prisma/client';
import { InvoiceInstallmentsService } from './invoice-installments.service';
import {
  generateInstallmentsSchema,
  replaceInstallmentsSchema,
} from './invoices.validation';

const d = (value: string) => new Date(`${value}T00:00:00.000Z`);

describe('InvoiceInstallmentsService', () => {
  let service: InvoiceInstallmentsService;

  const prismaMock = {
    invoice: { findFirst: vi.fn(), updateMany: vi.fn() },
    invoiceInstallment: {
      findMany: vi.fn(),
      updateMany: vi.fn(),
      createMany: vi.fn(),
    },
    incomingPayment: { aggregate: vi.fn() },
    log: { create: vi.fn() },
    $transaction: vi.fn(),
  };
  const actor = { id: 'user-1', fullname: 'Julia' };

  const invoice = {
    id: 'inv-1',
    invoiceNumber: '001/07-26/PPMI/FIN/MC',
    currency: 'IDR',
    issueDate: d('2026-07-20'),
    balanceDue: new Prisma.Decimal('1000.00'),
    grandTotal: new Prisma.Decimal('1000.00'),
    requestInvoice: { policy: { periodStart: d('2026-07-13') } },
  };

  // The rows createMany receives come back from findMany, like the database.
  let stored: object[] = [];

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      providers: [
        InvoiceInstallmentsService,
        { provide: PrismaService, useValue: prismaMock },
      ],
    }).compile();
    service = module.get(InvoiceInstallmentsService);
    vi.clearAllMocks();
    stored = [];
    prismaMock.$transaction.mockImplementation(async (cb) => cb(prismaMock));
    prismaMock.invoice.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.invoice.findFirst.mockResolvedValue(invoice);
    prismaMock.invoiceInstallment.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.invoiceInstallment.createMany.mockImplementation(
      async ({ data }) => {
        stored = data.map((row: { amount: string }, index: number) => ({
          id: `i-${index + 1}`,
          ...row,
          amount: new Prisma.Decimal(row.amount),
        }));
        return { count: data.length };
      },
    );
    prismaMock.invoiceInstallment.findMany.mockImplementation(
      async () => stored,
    );
    prismaMock.incomingPayment.aggregate.mockResolvedValue({
      _sum: { amount: null },
    });
  });

  describe('get', () => {
    it('allocates PAID payments to the oldest installment first', async () => {
      stored = [
        {
          id: 'i-1',
          installmentOrder: 1,
          dueDate: d('2020-01-01'),
          amount: new Prisma.Decimal('400'),
          notes: null,
        },
        {
          id: 'i-2',
          installmentOrder: 2,
          dueDate: d('2999-01-01'),
          amount: new Prisma.Decimal('600'),
          notes: null,
        },
      ];
      prismaMock.incomingPayment.aggregate.mockResolvedValue({
        _sum: { amount: new Prisma.Decimal('500') },
      });

      const result = await service.get('inv-1');

      expect(result).toMatchObject({
        invoiceId: 'inv-1',
        currency: 'IDR',
        balanceDue: '1000.00',
        paidAmount: '500.00',
        scheduledTotal: '1000.00',
        isBalanced: true,
      });
      expect(result.installments).toMatchObject([
        { installmentOrder: 1, amount: '400.00', status: 'PAID' },
        {
          installmentOrder: 2,
          amount: '600.00',
          paidAmount: '100.00',
          outstanding: '500.00',
          status: 'PARTIALLY_PAID',
          isOverdue: false,
        },
      ]);
      expect(
        prismaMock.incomingPayment.aggregate.mock.calls[0][0].where,
      ).toEqual({ invoiceId: 'inv-1', deletedAt: null, status: 'PAID' });
      expect(prismaMock.invoice.updateMany).not.toHaveBeenCalled();
    });

    it('is not balanced without a schedule', async () => {
      const result = await service.get('inv-1');
      expect(result).toMatchObject({
        scheduledTotal: '0.00',
        isBalanced: false,
        installments: [],
      });
    });

    it('404s on a missing invoice', async () => {
      prismaMock.invoice.findFirst.mockResolvedValue(null);
      await expect(service.get('x')).rejects.toThrow(NotFoundException);
    });
  });

  describe('replace', () => {
    const body = replaceInstallmentsSchema.parse({
      installments: [
        { dueDate: '2026-07-13', amount: '250.50', notes: 'First' },
        { dueDate: '2026-08-13', amount: 749.5 },
      ],
    });

    it('locks the invoice, replaces the rows and logs', async () => {
      const result = await service.replace('inv-1', body, actor);

      expect(prismaMock.invoice.updateMany).toHaveBeenCalledWith({
        where: { id: 'inv-1', deletedAt: null },
        data: { updatedAt: expect.any(Date) },
      });
      expect(prismaMock.invoiceInstallment.updateMany).toHaveBeenCalledWith({
        where: { invoiceId: 'inv-1', deletedAt: null },
        data: { deletedAt: expect.any(Date) },
      });
      expect(
        prismaMock.invoiceInstallment.createMany.mock.calls[0][0].data,
      ).toEqual([
        {
          invoiceId: 'inv-1',
          installmentOrder: 1,
          dueDate: d('2026-07-13'),
          amount: '250.50',
          notes: 'First',
        },
        {
          invoiceId: 'inv-1',
          installmentOrder: 2,
          dueDate: d('2026-08-13'),
          amount: '749.5',
          notes: null,
        },
      ]);
      expect(prismaMock.log.create.mock.calls[0][0].data).toMatchObject({
        action: 'UPDATE',
        referenceId: 'inv-1',
        referenceType: 'INVOICE',
      });
      expect(result).toMatchObject({
        scheduledTotal: '1000.00',
        isBalanced: true,
      });
      expect(result.installments[1].amount).toBe('749.50');
    });

    it('refuses a total different from the balance due', async () => {
      const short = replaceInstallmentsSchema.parse({
        installments: [{ dueDate: '2026-07-13', amount: '999.99' }],
      });
      await expect(service.replace('inv-1', short, actor)).rejects.toThrow(
        'Installments total 999.99 must equal the invoice balance due 1000.00',
      );
      expect(prismaMock.invoiceInstallment.createMany).not.toHaveBeenCalled();
    });

    it('falls back to the legacy grand total and refuses without either', async () => {
      prismaMock.invoice.findFirst.mockResolvedValue({
        ...invoice,
        balanceDue: null,
      });
      await expect(service.replace('inv-1', body, actor)).resolves.toBeTruthy();

      prismaMock.invoice.findFirst.mockResolvedValue({
        ...invoice,
        balanceDue: null,
        grandTotal: null,
      });
      await expect(service.replace('inv-1', body, actor)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('404s when the invoice is missing or deleted', async () => {
      prismaMock.invoice.updateMany.mockResolvedValue({ count: 0 });
      await expect(service.replace('x', body, actor)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('is allowed after payments were received', async () => {
      prismaMock.incomingPayment.aggregate.mockResolvedValue({
        _sum: { amount: new Prisma.Decimal('300') },
      });
      const result = await service.replace('inv-1', body, actor);
      expect(result.paidAmount).toBe('300.00');
      expect(result.installments[0].status).toBe('PAID');
    });
  });

  describe('generate', () => {
    it('splits the balance monthly from the policy period start', async () => {
      const result = await service.generate(
        'inv-1',
        generateInstallmentsSchema.parse({ count: 3 }),
        actor,
      );

      const rows =
        prismaMock.invoiceInstallment.createMany.mock.calls[0][0].data;
      expect(
        rows.map((row: { dueDate: Date; amount: string }) => [
          row.dueDate.toISOString().slice(0, 10),
          row.amount,
        ]),
      ).toEqual([
        ['2026-07-13', '333.33'],
        ['2026-08-13', '333.33'],
        ['2026-09-13', '333.34'],
      ]);
      expect(result.isBalanced).toBe(true);
      expect(prismaMock.log.create).toHaveBeenCalledTimes(1);
    });

    it('uses a given start date, else the issue date without a policy start', async () => {
      await service.generate(
        'inv-1',
        generateInstallmentsSchema.parse({ count: 1, startDate: '2026-10-01' }),
        actor,
      );
      expect(
        prismaMock.invoiceInstallment.createMany.mock.calls[0][0].data[0]
          .dueDate,
      ).toEqual(d('2026-10-01'));

      prismaMock.invoice.findFirst.mockResolvedValue({
        ...invoice,
        requestInvoice: { policy: { periodStart: null } },
      });
      await service.generate(
        'inv-1',
        generateInstallmentsSchema.parse({ count: 2 }),
        actor,
      );
      expect(
        prismaMock.invoiceInstallment.createMany.mock.calls[1][0].data[0]
          .dueDate,
      ).toEqual(d('2026-07-20'));
    });

    it('refuses without any start date', async () => {
      prismaMock.invoice.findFirst.mockResolvedValue({
        ...invoice,
        issueDate: null,
        requestInvoice: { policy: { periodStart: null } },
      });
      await expect(
        service.generate(
          'inv-1',
          generateInstallmentsSchema.parse({ count: 2 }),
          actor,
        ),
      ).rejects.toThrow(/startDate is required/);
    });
  });

  describe('remove', () => {
    it('soft deletes the schedule and logs', async () => {
      prismaMock.invoiceInstallment.updateMany.mockResolvedValue({ count: 2 });
      const result = await service.remove('inv-1', actor);

      expect(prismaMock.invoiceInstallment.updateMany).toHaveBeenCalledWith({
        where: { invoiceId: 'inv-1', deletedAt: null },
        data: { deletedAt: expect.any(Date) },
      });
      expect(prismaMock.log.create).toHaveBeenCalledTimes(1);
      expect(result.installments).toEqual([]);
    });

    it('does not log when there was no schedule', async () => {
      await service.remove('inv-1', actor);
      expect(prismaMock.log.create).not.toHaveBeenCalled();
    });
  });
});
