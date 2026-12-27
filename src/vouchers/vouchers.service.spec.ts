import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../common/services/prisma.service';
import { Prisma } from '../generated/prisma/client';
import { VOUCHER_NUMBER_TAKEN, VouchersService } from './vouchers.service';
import {
  createVoucherSchema,
  listVouchersQuerySchema,
  markVoucherPaidSchema,
  rejectVoucherSchema,
} from './vouchers.validation';

describe('voucher schemas', () => {
  it('accepts positive amounts with at most 2 decimals', () => {
    const parse = (amount: unknown) =>
      createVoucherSchema.safeParse({ type: 'GENERAL', amount });
    expect(parse('1500000.50').success).toBe(true);
    expect(parse(250).success).toBe(true);
    expect(parse('0').success).toBe(false);
    expect(parse('0.00').success).toBe(false);
    expect(parse('-5').success).toBe(false);
    expect(parse('1.234').success).toBe(false);
    expect(parse('12345678901234567').success).toBe(false);
  });

  it('only accepts IDR or USD and known types', () => {
    expect(
      createVoucherSchema.safeParse({ type: 'GENERAL', currency: 'EUR' })
        .success,
    ).toBe(false);
    expect(createVoucherSchema.safeParse({ type: 'OTHER' }).success).toBe(
      false,
    );
    expect(createVoucherSchema.safeParse({ type: 'OPERATIONAL' }).success).toBe(
      true,
    );
    expect(createVoucherSchema.safeParse({ type: 'PETTY_CASH' }).success).toBe(
      true,
    );
  });

  it('requires notes to reject and a date to mark paid', () => {
    expect(rejectVoucherSchema.safeParse({ notes: ' ' }).success).toBe(false);
    expect(rejectVoucherSchema.safeParse({ notes: 'Salah' }).success).toBe(
      true,
    );
    expect(markVoucherPaidSchema.safeParse({}).success).toBe(false);
    expect(
      markVoucherPaidSchema.safeParse({ paidAt: '2026-12-20' }).success,
    ).toBe(true);
  });

  it('defaults and caps paging', () => {
    expect(listVouchersQuerySchema.parse({})).toMatchObject({
      page: 1,
      limit: 50,
    });
    expect(listVouchersQuerySchema.safeParse({ limit: '201' }).success).toBe(
      false,
    );
  });
});

describe('VouchersService', () => {
  let service: VouchersService;

  const prismaMock = {
    voucher: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
      updateMany: vi.fn(),
    },
    invoice: { findFirst: vi.fn() },
    incomingPayment: { findFirst: vi.fn() },
    outgoingPayment: { findFirst: vi.fn() },
    outgoingInstallment: { findFirst: vi.fn() },
    bank: { findFirst: vi.fn() },
    log: { create: vi.fn() },
    $transaction: vi.fn(),
  };

  const maker = {
    id: 'maker-1',
    fullname: 'Finance Staff',
    role: 'USER' as const,
  };
  const head = {
    id: 'head-1',
    fullname: 'Direktur',
    role: 'USER' as const,
  };
  const admin = {
    id: 'maker-1',
    fullname: 'Admin',
    role: 'SUPERADMIN' as const,
  };
  const november = new Date('2026-11-15T00:00:00.000Z');

  const voucher = (overrides: Record<string, unknown> = {}) => ({
    id: 'v-1',
    voucherNumber: '001/PV-PPMI/11/2026',
    type: 'GENERAL',
    status: 'DRAFT',
    voucherDate: november,
    dueDate: null,
    currency: 'IDR',
    amount: new Prisma.Decimal('1500000'),
    amountInWords: 'One million five hundred thousand Indonesian Rupiah.',
    description: 'Biaya gedung',
    payee: 'PT Gedung',
    bankId: null,
    invoiceId: null,
    incomingPaymentId: null,
    outgoingPaymentId: null,
    outgoingInstallmentId: null,
    createdById: maker.id,
    paidAt: null,
    invoice: null,
    incomingPayment: null,
    outgoingPayment: null,
    outgoingInstallment: null,
    ...overrides,
  });

  const createdData = () => prismaMock.voucher.create.mock.calls[0][0].data;
  const updateData = () => prismaMock.voucher.updateMany.mock.calls[0][0];

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      providers: [
        VouchersService,
        { provide: PrismaService, useValue: prismaMock },
      ],
    }).compile();
    service = module.get(VouchersService);
    vi.clearAllMocks();
    prismaMock.$transaction.mockImplementation(async (cb) => cb(prismaMock));
    prismaMock.voucher.findMany.mockResolvedValue([]);
    prismaMock.voucher.create.mockImplementation(async ({ data }) => ({
      id: 'v-new',
      invoice: null,
      incomingPayment: null,
      outgoingPayment: null,
      outgoingInstallment: null,
      ...data,
      amount: new Prisma.Decimal(data.amount),
    }));
    prismaMock.voucher.updateMany.mockResolvedValue({ count: 1 });
  });

  describe('number generation', () => {
    it('starts at 001 for the month of the voucher date', async () => {
      await expect(service.generateNumber(november)).resolves.toBe(
        '001/PV-PPMI/11/2026',
      );
      expect(prismaMock.voucher.findMany.mock.calls[0][0].where).toEqual({
        voucherNumber: { endsWith: '/PV-PPMI/11/2026' },
      });
    });

    it('continues after the highest number and ignores foreign formats', async () => {
      prismaMock.voucher.findMany.mockResolvedValue([
        { voucherNumber: '036/PV-PPMI/11/2026' },
        { voucherNumber: '009/PV-PPMI/11/2026' },
        { voucherNumber: 'X037/PV-PPMI/11/2026' },
        { voucherNumber: 'abc/PV-PPMI/11/2026' },
      ]);
      await expect(service.generateNumber(november)).resolves.toBe(
        '037/PV-PPMI/11/2026',
      );
    });

    it('retries a generated number lost to a race, up to 3 times', async () => {
      prismaMock.voucher.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ voucherNumber: '001/PV-PPMI/11/2026' }]);
      prismaMock.voucher.create
        .mockRejectedValueOnce({ code: 'P2002' })
        .mockImplementationOnce(async ({ data }) => ({ id: 'v-2', ...data }));

      const result = await service.create(
        {
          type: 'GENERAL',
          voucherDate: november,
          amount: '100',
          currency: 'IDR',
          payee: 'Club',
          description: 'Iuran',
        },
        maker,
      );
      expect(result.voucherNumber).toBe('002/PV-PPMI/11/2026');
      expect(prismaMock.voucher.create).toHaveBeenCalledTimes(2);

      vi.clearAllMocks();
      prismaMock.$transaction.mockImplementation(async (cb) => cb(prismaMock));
      prismaMock.voucher.findMany.mockResolvedValue([]);
      prismaMock.voucher.create.mockRejectedValue({ code: 'P2002' });
      await expect(
        service.create(
          {
            type: 'GENERAL',
            voucherDate: november,
            amount: '100',
            currency: 'IDR',
            payee: 'Club',
            description: 'Iuran',
          },
          maker,
        ),
      ).rejects.toThrow(VOUCHER_NUMBER_TAKEN);
      expect(prismaMock.voucher.create).toHaveBeenCalledTimes(3);
    });

    it('refuses a typed number that is already used', async () => {
      prismaMock.voucher.findFirst.mockResolvedValue({ id: 'other' });
      await expect(
        service.create(
          {
            type: 'GENERAL',
            voucherNumber: '037/PV-PPMI/11/2026',
            amount: '100',
            currency: 'IDR',
            payee: 'Club',
            description: 'Iuran',
          },
          maker,
        ),
      ).rejects.toThrow(VOUCHER_NUMBER_TAKEN);
      expect(prismaMock.voucher.create).not.toHaveBeenCalled();
    });
  });

  describe('create', () => {
    it('makes a GENERAL DRAFT with words, bank snapshot and signer', async () => {
      prismaMock.bank.findFirst.mockResolvedValue({
        id: 'bank-1',
        name: 'BCA',
        accountName: 'PT PPMI',
        accountNumber: '123',
      });

      const result = await service.create(
        {
          type: 'GENERAL',
          voucherDate: november,
          dueDate: new Date('2026-11-30T00:00:00.000Z'),
          amount: '1500000.5',
          currency: 'IDR',
          payee: 'PT Gedung',
          description: 'Biaya gedung',
          bankId: 'bank-1',
          acknowledgedByName: 'Head Ops',
        },
        maker,
      );

      expect(createdData()).toMatchObject({
        voucherNumber: '001/PV-PPMI/11/2026',
        status: 'DRAFT',
        type: 'GENERAL',
        amount: '1500000.50',
        amountInWords:
          'One million five hundred thousand Indonesian Rupiah and fifty cents.',
        bankName: 'BCA',
        bankAccountNumber: '123',
        signedByName: 'Finance Staff',
        acknowledgedByName: 'Head Ops',
        createdById: 'maker-1',
        invoiceId: null,
        outgoingPaymentId: null,
      });
      expect(result.amountInWords).toContain('fifty cents');
      expect(prismaMock.log.create.mock.calls[0][0].data).toMatchObject({
        action: 'CREATE',
        referenceType: 'VOUCHER',
      });
    });

    it('requires payee and description for GENERAL and refuses links', async () => {
      const base = {
        type: 'GENERAL' as const,
        amount: '100',
        currency: 'IDR' as const,
      };
      await expect(
        service.create({ ...base, description: 'x' }, maker),
      ).rejects.toThrow('payee is required for GENERAL vouchers');
      await expect(
        service.create({ ...base, payee: 'x' }, maker),
      ).rejects.toThrow('description is required for GENERAL vouchers');
      await expect(
        service.create(
          { ...base, payee: 'x', description: 'y', invoiceId: 'inv-1' },
          maker,
        ),
      ).rejects.toThrow('invoiceId is not allowed for GENERAL vouchers');
      await expect(
        service.create({ ...base, payee: 'x', description: 'y' }, maker),
      ).resolves.toBeDefined();
      await expect(
        service.create(
          { type: 'GENERAL', payee: 'x', description: 'y', currency: 'IDR' },
          maker,
        ),
      ).rejects.toThrow('amount is required');
    });

    it('refuses a due date on premium vouchers', async () => {
      await expect(
        service.create(
          {
            type: 'PREMIUM_INSURED',
            invoiceId: 'inv-1',
            dueDate: november,
          },
          maker,
        ),
      ).rejects.toThrow('Only GENERAL vouchers can have a due date');
    });

    it('PREMIUM_INSURED needs an invoice and defaults from it', async () => {
      await expect(
        service.create({ type: 'PREMIUM_INSURED' }, maker),
      ).rejects.toThrow('invoiceId is required for PREMIUM_INSURED vouchers');

      prismaMock.invoice.findFirst.mockResolvedValue(null);
      await expect(
        service.create({ type: 'PREMIUM_INSURED', invoiceId: 'x' }, maker),
      ).rejects.toThrow('Invoice not found');

      prismaMock.invoice.findFirst.mockResolvedValue({
        id: 'inv-1',
        currency: 'USD',
        balanceDue: new Prisma.Decimal('2500'),
        grandTotal: new Prisma.Decimal('2500'),
        billToName: 'PT Client',
      });
      await service.create(
        {
          type: 'PREMIUM_INSURED',
          invoiceId: 'inv-1',
          outgoingPaymentId: undefined,
        },
        maker,
      );
      expect(createdData()).toMatchObject({
        currency: 'USD',
        amount: '2500.00',
        payee: 'PT Client',
        invoiceId: 'inv-1',
        incomingPaymentId: null,
        amountInWords: 'Two thousand five hundred US Dollars.',
      });
    });

    it('PREMIUM_INSURED takes the amount of an incoming payment of the invoice', async () => {
      prismaMock.invoice.findFirst.mockResolvedValue({
        id: 'inv-1',
        currency: 'IDR',
        balanceDue: new Prisma.Decimal('2500'),
        grandTotal: null,
        billToName: 'PT Client',
      });
      prismaMock.incomingPayment.findFirst.mockResolvedValueOnce({
        invoiceId: 'inv-other',
        amount: new Prisma.Decimal('1000'),
      });
      await expect(
        service.create(
          {
            type: 'PREMIUM_INSURED',
            invoiceId: 'inv-1',
            incomingPaymentId: 'ip-1',
          },
          maker,
        ),
      ).rejects.toThrow('Incoming payment does not belong to the invoice');

      prismaMock.incomingPayment.findFirst.mockResolvedValueOnce({
        invoiceId: 'inv-1',
        amount: new Prisma.Decimal('1000'),
      });
      await service.create(
        {
          type: 'PREMIUM_INSURED',
          invoiceId: 'inv-1',
          incomingPaymentId: 'ip-1',
          payee: 'Override',
        },
        maker,
      );
      expect(createdData()).toMatchObject({
        amount: '1000.00',
        payee: 'Override',
        incomingPaymentId: 'ip-1',
      });
    });

    it('PREMIUM_INSURANCE needs an outgoing payment and defaults from it', async () => {
      await expect(
        service.create({ type: 'PREMIUM_INSURANCE' }, maker),
      ).rejects.toThrow(
        'outgoingPaymentId is required for PREMIUM_INSURANCE vouchers',
      );
      await expect(
        service.create(
          {
            type: 'PREMIUM_INSURANCE',
            outgoingPaymentId: 'op-1',
            invoiceId: 'inv-1',
          },
          maker,
        ),
      ).rejects.toThrow('invoiceId is not allowed for PREMIUM_INSURANCE');

      prismaMock.outgoingPayment.findFirst.mockResolvedValue({
        id: 'op-1',
        amount: new Prisma.Decimal('9000'),
        currency: 'IDR',
        policyParticipant: { insuranceCompany: { name: 'Asuransi ABC' } },
      });
      prismaMock.outgoingInstallment.findFirst.mockResolvedValueOnce({
        outgoingPaymentId: 'op-2',
        amount: new Prisma.Decimal('3000'),
      });
      await expect(
        service.create(
          {
            type: 'PREMIUM_INSURANCE',
            outgoingPaymentId: 'op-1',
            outgoingInstallmentId: 'oi-1',
          },
          maker,
        ),
      ).rejects.toThrow(
        'Outgoing installment does not belong to the outgoing payment',
      );

      prismaMock.outgoingInstallment.findFirst.mockResolvedValueOnce({
        outgoingPaymentId: 'op-1',
        amount: new Prisma.Decimal('3000'),
      });
      await service.create(
        {
          type: 'PREMIUM_INSURANCE',
          outgoingPaymentId: 'op-1',
          outgoingInstallmentId: 'oi-1',
        },
        maker,
      );
      expect(createdData()).toMatchObject({
        currency: 'IDR',
        amount: '3000.00',
        payee: 'Asuransi ABC',
        outgoingPaymentId: 'op-1',
        outgoingInstallmentId: 'oi-1',
        invoiceId: null,
      });

      vi.mocked(prismaMock.voucher.create).mockClear();
      await service.create(
        { type: 'PREMIUM_INSURANCE', outgoingPaymentId: 'op-1' },
        maker,
      );
      expect(createdData()).toMatchObject({ amount: '9000.00' });
    });

    it('refuses an unknown bank', async () => {
      prismaMock.bank.findFirst.mockResolvedValue(null);
      await expect(
        service.create(
          {
            type: 'GENERAL',
            amount: '1',
            currency: 'IDR',
            payee: 'x',
            description: 'y',
            bankId: 'nope',
          },
          maker,
        ),
      ).rejects.toThrow('Bank not found');
    });
  });

  describe('update', () => {
    it('only changes DRAFT or REJECTED vouchers', async () => {
      prismaMock.voucher.findFirst.mockResolvedValue(
        voucher({ status: 'WAITING_APPROVAL' }),
      );
      await expect(
        service.update('v-1', { amount: '5' }, maker),
      ).rejects.toThrow(
        'Voucher can only be changed in DRAFT or REJECTED status',
      );
    });

    it('recomputes words, keeps the status and guards on it', async () => {
      prismaMock.voucher.findFirst.mockResolvedValue(
        voucher({ status: 'REJECTED' }),
      );
      await service.update('v-1', { amount: '2000000' }, maker);

      expect(updateData().where).toEqual({
        id: 'v-1',
        deletedAt: null,
        status: 'REJECTED',
      });
      expect(updateData().data).toMatchObject({
        amount: '2000000.00',
        amountInWords: 'Two million Indonesian Rupiah.',
        payee: 'PT Gedung',
      });
      expect(updateData().data.status).toBeUndefined();
    });

    it('fails on a concurrent change', async () => {
      prismaMock.voucher.findFirst.mockResolvedValue(voucher());
      prismaMock.voucher.updateMany.mockResolvedValue({ count: 0 });
      await expect(
        service.update('v-1', { amount: '5' }, maker),
      ).rejects.toThrow('Voucher changed concurrently; retry the request');
    });

    it('re-defaults from a new link and drops links of the old type', async () => {
      prismaMock.voucher.findFirst.mockResolvedValue(
        voucher({ dueDate: november }),
      );
      prismaMock.invoice.findFirst.mockResolvedValue({
        id: 'inv-1',
        currency: 'USD',
        balanceDue: new Prisma.Decimal('700'),
        grandTotal: null,
        billToName: 'PT Client',
      });
      await service.update(
        'v-1',
        { type: 'PREMIUM_INSURED', invoiceId: 'inv-1' },
        maker,
      );
      expect(updateData().data).toMatchObject({
        type: 'PREMIUM_INSURED',
        invoiceId: 'inv-1',
        currency: 'USD',
        amount: '700.00',
        payee: 'PT Client',
        dueDate: null,
        outgoingPaymentId: null,
      });
    });
  });

  describe('state machine', () => {
    it('deletes only DRAFT or REJECTED', async () => {
      prismaMock.voucher.findFirst.mockResolvedValue(
        voucher({ status: 'APPROVED' }),
      );
      await expect(service.delete('v-1', maker)).rejects.toThrow(
        BadRequestException,
      );

      prismaMock.voucher.findFirst.mockResolvedValue(voucher());
      await expect(service.delete('v-1', maker)).resolves.toEqual({
        id: 'v-1',
      });
      expect(updateData().data.deletedAt).toBeInstanceOf(Date);
    });

    it('returns 404 for a missing voucher', async () => {
      prismaMock.voucher.findFirst.mockResolvedValue(null);
      await expect(service.get('x')).rejects.toThrow(NotFoundException);
    });

    it('submits a REJECTED voucher and clears the notes', async () => {
      prismaMock.voucher.findFirst.mockResolvedValue(
        voucher({ status: 'REJECTED', rejectionNotes: 'Salah' }),
      );
      await service.submit('v-1', maker);
      expect(updateData().where.status).toBe('REJECTED');
      expect(updateData().data).toMatchObject({
        status: 'WAITING_APPROVAL',
        rejectionNotes: null,
      });
      expect(updateData().data.submittedAt).toBeInstanceOf(Date);
    });

    it('does not submit an APPROVED voucher', async () => {
      prismaMock.voucher.findFirst.mockResolvedValue(
        voucher({ status: 'APPROVED' }),
      );
      await expect(service.submit('v-1', maker)).rejects.toThrow(
        'Voucher can only be submitted in DRAFT or REJECTED status',
      );
    });

    it('approves only WAITING_APPROVAL, and not by the maker', async () => {
      prismaMock.voucher.findFirst.mockResolvedValue(voucher());
      await expect(service.approve('v-1', head)).rejects.toThrow(
        BadRequestException,
      );

      prismaMock.voucher.findFirst.mockResolvedValue(
        voucher({ status: 'WAITING_APPROVAL' }),
      );
      await expect(service.approve('v-1', maker)).rejects.toThrow(
        ForbiddenException,
      );

      await service.approve('v-1', head);
      expect(updateData().where.status).toBe('WAITING_APPROVAL');
      expect(updateData().data).toMatchObject({
        status: 'APPROVED',
        approvedById: 'head-1',
        approvedByName: 'Direktur',
      });
      expect(prismaMock.log.create.mock.calls[0][0].data.action).toBe(
        'APPROVE',
      );
    });

    it('lets a SUPERADMIN approve a voucher they made', async () => {
      prismaMock.voucher.findFirst.mockResolvedValue(
        voucher({ status: 'WAITING_APPROVAL' }),
      );
      await expect(service.approve('v-1', admin)).resolves.toBeDefined();
    });

    it('rejects with notes', async () => {
      prismaMock.voucher.findFirst.mockResolvedValue(
        voucher({ status: 'WAITING_APPROVAL' }),
      );
      await service.reject('v-1', { notes: 'Nominal salah' }, head);
      expect(updateData().data).toEqual({
        status: 'REJECTED',
        rejectionNotes: 'Nominal salah',
      });
      expect(prismaMock.log.create.mock.calls[0][0].data.action).toBe('REJECT');
    });
  });

  describe('mark paid', () => {
    const paidAt = new Date('2026-12-01T00:00:00.000Z');

    it('only for APPROVED office vouchers not yet paid', async () => {
      prismaMock.voucher.findFirst.mockResolvedValue(
        voucher({ type: 'PREMIUM_INSURED', status: 'APPROVED' }),
      );
      await expect(service.markPaid('v-1', { paidAt }, maker)).rejects.toThrow(
        'Only GENERAL, OPERATIONAL and PETTY_CASH vouchers can be marked as paid',
      );

      prismaMock.voucher.findFirst.mockResolvedValue(
        voucher({ status: 'WAITING_APPROVAL' }),
      );
      await expect(service.markPaid('v-1', { paidAt }, maker)).rejects.toThrow(
        'Only an APPROVED voucher can be marked as paid',
      );

      prismaMock.voucher.findFirst.mockResolvedValue(
        voucher({ status: 'APPROVED', paidAt }),
      );
      await expect(service.markPaid('v-1', { paidAt }, maker)).rejects.toThrow(
        'Voucher is already marked as paid',
      );
    });

    it('sets paidAt guarded on status and paidAt', async () => {
      prismaMock.voucher.findFirst.mockResolvedValue(
        voucher({ status: 'APPROVED' }),
      );
      await service.markPaid('v-1', { paidAt }, maker);
      expect(updateData()).toEqual({
        where: { id: 'v-1', deletedAt: null, status: 'APPROVED', paidAt: null },
        data: { paidAt },
      });
    });
  });

  describe('operational vouchers and petty cash', () => {
    const june = new Date('2026-06-26T00:00:00.000Z');

    it.each([
      ['OPERATIONAL', '001/OPV-PPMI/06-2026', '/OPV-PPMI/06-2026'],
      ['PETTY_CASH', '001/FIN-PPMI/06-2026', '/FIN-PPMI/06-2026'],
    ] as const)(
      'numbers %s vouchers in their own monthly series',
      async (type, first, suffix) => {
        await expect(service.generateNumber(june, type)).resolves.toBe(first);
        expect(prismaMock.voucher.findMany.mock.calls[0][0].where).toEqual({
          voucherNumber: { endsWith: suffix },
        });
      },
    );

    it('continues after numbers typed by hand on GENERAL vouchers', async () => {
      prismaMock.voucher.findMany.mockResolvedValue([
        { voucherNumber: '001/OPV-PPMI/06-2026' },
        { voucherNumber: '003/OPV-PPMI/06-2026' },
      ]);
      await expect(service.generateNumber(june, 'OPERATIONAL')).resolves.toBe(
        '004/OPV-PPMI/06-2026',
      );
    });

    it('keeps the Payment Voucher series for premium and general vouchers', async () => {
      await expect(
        service.generateNumber(june, 'PREMIUM_INSURED'),
      ).resolves.toBe('001/PV-PPMI/06/2026');
    });

    it('creates an OPERATIONAL draft in Rupiah with an OPV number', async () => {
      const created = await service.create(
        {
          type: 'OPERATIONAL',
          voucherDate: june,
          amount: '3000000',
          description: 'Pembelian kabel listrik dan lampu',
        },
        maker,
      );

      expect(createdData()).toMatchObject({
        voucherNumber: '001/OPV-PPMI/06-2026',
        type: 'OPERATIONAL',
        status: 'DRAFT',
        currency: 'IDR',
        amount: '3000000.00',
        payee: null,
        dueDate: null,
        signedByName: 'Finance Staff',
      });
      expect(created.amountInWords).toBe('Three million Indonesian Rupiah.');
    });

    it('creates a PETTY_CASH draft with a FIN number', async () => {
      await service.create(
        {
          type: 'PETTY_CASH',
          voucherDate: new Date('2026-06-12T00:00:00.000Z'),
          amount: '3000000',
          description: 'Pengajuan Petty Cash weekly (tgl. 12 - 26 Juni 2026)',
        },
        maker,
      );
      expect(createdData().voucherNumber).toBe('001/FIN-PPMI/06-2026');
    });

    it.each(['OPERATIONAL', 'PETTY_CASH'] as const)(
      'requires a description and refuses links and a due date on %s',
      async (type) => {
        await expect(
          service.create({ type, amount: '1000' }, maker),
        ).rejects.toThrow(`description is required for ${type} vouchers`);
        await expect(
          service.create(
            { type, amount: '1000', description: 'x', invoiceId: 'inv-1' },
            maker,
          ),
        ).rejects.toThrow(`invoiceId is not allowed for ${type} vouchers`);
        await expect(
          service.create(
            { type, amount: '1000', description: 'x', dueDate: june },
            maker,
          ),
        ).rejects.toThrow('Only GENERAL vouchers can have a due date');
        expect(prismaMock.voucher.create).not.toHaveBeenCalled();
      },
    );

    it('refuses to move a voucher to another number series', async () => {
      prismaMock.voucher.findFirst.mockResolvedValue(voucher());
      await expect(
        service.update('v-1', { type: 'OPERATIONAL' }, maker),
      ).rejects.toThrow(
        'A GENERAL voucher cannot become OPERATIONAL: they use different number series, so create a new voucher',
      );
      expect(prismaMock.voucher.updateMany).not.toHaveBeenCalled();
    });

    it.each(['OPERATIONAL', 'PETTY_CASH'])(
      'marks an approved %s voucher as paid',
      async (type) => {
        const paidAt = new Date('2026-06-27T00:00:00.000Z');
        prismaMock.voucher.findFirst.mockResolvedValue(
          voucher({ type, status: 'APPROVED' }),
        );
        await service.markPaid('v-1', { paidAt }, maker);
        expect(updateData().data).toEqual({ paidAt });
      },
    );
  });

  describe('list and detail', () => {
    it('builds filters and flattens the outgoing payment summary', async () => {
      prismaMock.voucher.findMany.mockResolvedValue([
        voucher({
          type: 'PREMIUM_INSURANCE',
          amountInWords: null,
          outgoingPayment: {
            id: 'op-1',
            amount: new Prisma.Decimal('9000'),
            currency: 'IDR',
            status: 'WAITING_PAYMENT',
            policyParticipant: {
              insuranceCompany: { id: 'ic-1', name: 'Asuransi ABC' },
              policy: null,
              quotation: { policy: { policyNumber: 'POL-01' } },
            },
          },
        }),
      ]);
      prismaMock.voucher.count.mockResolvedValue(1);

      const result = await service.list(
        listVouchersQuerySchema.parse({
          q: 'gedung',
          type: 'GENERAL',
          dueDateFrom: '2026-11-01',
          dueDateTo: '2026-11-30',
        }),
      );

      const where = prismaMock.voucher.findMany.mock.calls[0][0].where;
      expect(where).toMatchObject({
        deletedAt: null,
        type: 'GENERAL',
        dueDate: {
          gte: new Date('2026-11-01T00:00:00.000Z'),
          lte: new Date('2026-11-30T00:00:00.000Z'),
        },
      });
      expect(where.OR).toHaveLength(3);
      expect(result).toMatchObject({ total: 1, page: 1, limit: 50 });
      expect(result.items[0].outgoingPayment).toMatchObject({
        insurerName: 'Asuransi ABC',
        policyNumber: 'POL-01',
      });
      expect(result.items[0].amountInWords).toBe(
        'One million five hundred thousand Indonesian Rupiah.',
      );
    });
  });
});
