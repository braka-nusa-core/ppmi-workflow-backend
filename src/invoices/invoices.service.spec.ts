import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../common/services/prisma.service';
import { Prisma } from '../generated/prisma/client';
import { InvoiceNumbersService } from './invoice-numbers.service';
import { InvoicesService } from './invoices.service';
import {
  createInvoiceSchema,
  generateInstallmentsSchema,
  replaceInstallmentsSchema,
  updateInvoiceSchema,
} from './invoices.validation';

const SAMPLE_WORDS =
  'Forty-three million one hundred thousand one hundred ninety-five Indonesian Rupiah and twenty-five cents.';

describe('InvoicesService', () => {
  let service: InvoicesService;

  const prismaMock = {
    invoice: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    invoiceItem: { updateMany: vi.fn(), createMany: vi.fn() },
    requestInvoice: { findFirst: vi.fn(), updateMany: vi.fn() },
    vessel: { findFirst: vi.fn() },
    policy: { findFirst: vi.fn() },
    policyParticipant: { findFirst: vi.fn() },
    bank: { findFirst: vi.fn() },
    incomingPayment: { count: vi.fn(), aggregate: vi.fn() },
    log: { create: vi.fn() },
    $transaction: vi.fn(),
  };
  const numbersMock = { generate: vi.fn() };
  const actor = { id: 'user-1', fullname: 'Julia' };

  const body = createInvoiceSchema.parse({
    issueDate: '2026-07-20',
    currency: 'IDR',
    billToName: 'PT. Kertas Nusantara',
    items: [
      {
        description: 'DEWI SAMUDRA XXI',
        sumInsured: 28633463500,
        rate: 0.15,
        total: 1,
      },
    ],
    stampDutyPolicyCost: '150000',
    bankId: 'bank-1',
  });
  const bank = {
    id: 'bank-1',
    name: 'Bank Mandiri Tbk',
    accountName: 'PT Pandi Proteksi Marine Indonesia',
    accountNumber: '157.00.44.004449',
  };

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      providers: [
        InvoicesService,
        { provide: PrismaService, useValue: prismaMock },
        { provide: InvoiceNumbersService, useValue: numbersMock },
      ],
    }).compile();
    service = module.get(InvoicesService);
    vi.clearAllMocks();
    prismaMock.$transaction.mockImplementation(async (cb) => cb(prismaMock));
    prismaMock.requestInvoice.findFirst.mockResolvedValue({
      id: 'rfi-1',
      policyId: 'policy-1',
      status: 'READY_FOR_INVOICE',
    });
    prismaMock.invoice.count.mockResolvedValue(0);
    prismaMock.invoice.findFirst.mockResolvedValue(null);
    prismaMock.invoice.findMany.mockResolvedValue([]);
    prismaMock.requestInvoice.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.bank.findFirst.mockResolvedValue(bank);
    prismaMock.policy.findFirst.mockResolvedValue({
      quotation: { insuranceTypeId: 'type-1' },
    });
    prismaMock.invoice.create.mockImplementation(async ({ data }) => ({
      id: 'inv-1',
      invoiceNumber: data.invoiceNumber,
    }));
    numbersMock.generate.mockResolvedValue('001/07-26/PPMI/FIN/MC');
  });

  describe('preview', () => {
    it('computes totals and words, ignoring a client total', () => {
      // total: 1 is a given total, so it wins; use the derived case below.
      const derived = createInvoiceSchema.parse({
        ...body,
        items: [{ description: 'X', sumInsured: '28633463500', rate: '0.15' }],
      });
      const result = service.preview(derived);

      expect(result.items[0].total).toBe('42950195.25');
      expect(result.grossPremium).toBe('42950195.25');
      expect(result.nettPremium).toBe('42950195.25');
      expect(result.balanceDue).toBe('43100195.25');
      expect(result.amountInWords).toBe(SAMPLE_WORDS);
      expect(prismaMock.invoice.create).not.toHaveBeenCalled();
    });

    it('rejects a discount larger than the gross premium', () => {
      const bad = createInvoiceSchema.parse({
        ...body,
        items: [{ description: 'X', total: '100' }],
        discount: '100.01',
      });
      expect(() => service.preview(bad)).toThrow(BadRequestException);
    });
  });

  describe('create', () => {
    const sample = createInvoiceSchema.parse({
      ...body,
      items: [{ description: 'X', sumInsured: '28633463500', rate: '0.15' }],
    });

    it('stores UNPAID with computed amounts, legacy columns and bank copy', async () => {
      const result = await service.create('rfi-1', sample, actor);

      expect(result.invoiceNumber).toBe('001/07-26/PPMI/FIN/MC');
      expect(numbersMock.generate).toHaveBeenCalledWith(
        sample.issueDate,
        'type-1',
      );
      const data = prismaMock.invoice.create.mock.calls[0][0].data;
      expect(data).toMatchObject({
        requestInvoiceId: 'rfi-1',
        status: 'UNPAID',
        paymentTermDays: 14,
        grossPremium: '42950195.25',
        discount: '0.00',
        nettPremium: '42950195.25',
        stampDutyPolicyCost: '150000.00',
        balanceDue: '43100195.25',
        subtotal: '42950195.25',
        grandTotal: '43100195.25',
        ppn: null,
        amountInWords: SAMPLE_WORDS,
        bankName: 'Bank Mandiri Tbk',
        bankAccountNumber: '157.00.44.004449',
        issuedById: 'user-1',
      });
      expect(data.dueDate.toISOString()).toBe('2026-08-03T00:00:00.000Z');
      expect(data.items.create[0]).toMatchObject({
        sortOrder: 0,
        total: '42950195.25',
      });
      expect(prismaMock.log.create.mock.calls[0][0].data.referenceType).toBe(
        'INVOICE',
      );
    });

    it('keeps a supplied number and does not generate one', async () => {
      await service.create(
        'rfi-1',
        { ...sample, invoiceNumber: '007/07-26/PPMI/FIN/MC' },
        actor,
      );
      expect(numbersMock.generate).not.toHaveBeenCalled();
    });

    it('refuses a request that is not READY_FOR_INVOICE', async () => {
      prismaMock.requestInvoice.findFirst.mockResolvedValue({
        id: 'rfi-1',
        status: 'RFI_SUBMITTED',
      });
      await expect(service.create('rfi-1', sample, actor)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('refuses a second invoice without a vessel for the same request', async () => {
      prismaMock.invoice.findFirst.mockResolvedValue({
        invoiceNumber: '001/07-26/PPMI/FIN/MC',
      });
      await expect(service.create('rfi-1', sample, actor)).rejects.toThrow(
        /without a vessel already exists/,
      );
      expect(prismaMock.invoice.create).not.toHaveBeenCalled();
    });

    it('refuses a number typed by Finance that is taken, and an unknown bank', async () => {
      prismaMock.invoice.findFirst.mockResolvedValue({ id: 'other' });
      await expect(
        service.create(
          'rfi-1',
          { ...sample, invoiceNumber: '007/07-26/PPMI/FIN/MC' },
          actor,
        ),
      ).rejects.toThrow(/already used/);
      expect(prismaMock.invoice.create).not.toHaveBeenCalled();

      prismaMock.invoice.findFirst.mockResolvedValue(null);
      prismaMock.bank.findFirst.mockResolvedValue(null);
      await expect(service.create('rfi-1', sample, actor)).rejects.toThrow(
        'Bank not found',
      );
    });

    it('retries with the next generated number when another invoice took it', async () => {
      prismaMock.invoice.create
        .mockRejectedValueOnce({ code: 'P2002' })
        .mockImplementationOnce(async (args) => ({
          id: 'inv-2',
          invoiceNumber: args.data.invoiceNumber,
        }));

      const result = await service.create('rfi-1', sample, actor);

      expect(result.id).toBe('inv-2');
      expect(prismaMock.invoice.create).toHaveBeenCalledTimes(2);
    });

    it('does not retry a number typed by Finance', async () => {
      prismaMock.invoice.findFirst.mockResolvedValue(null);
      prismaMock.invoice.create.mockRejectedValue({ code: 'P2002' });

      await expect(
        service.create(
          'rfi-1',
          { ...sample, invoiceNumber: '007/07-26/PPMI/FIN/MC' },
          actor,
        ),
      ).rejects.toThrow(/already used/);
      expect(prismaMock.invoice.create).toHaveBeenCalledTimes(1);
    });

    it('maps a Prisma P2002 to a 400 after the retries run out', async () => {
      prismaMock.invoice.create.mockRejectedValue({ code: 'P2002' });
      await expect(service.create('rfi-1', sample, actor)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('returns 404 for an unknown request', async () => {
      prismaMock.requestInvoice.findFirst.mockResolvedValue(null);
      await expect(service.create('x', sample, actor)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('draft', () => {
    const quotation = {
      id: 'q-1',
      insuranceTypeId: 'type-1',
      interest: 'Coal',
      sumInsured: new Prisma.Decimal('28633463500'),
      sumInsuredCurrency: 'IDR',
      rate: new Prisma.Decimal('0.15'),
      client: { name: 'PT. Kertas Nusantara', address: 'Menara Bidakara' },
      insuranceType: { code: 'CARGO' },
      cargoQuotation: {
        voyageFrom: 'Tanjung Perak',
        voyageTo: 'Mangkajang',
        interestInsured: 'As Per List',
        etd: new Date('2026-07-01T00:00:00Z'),
        eta: new Date('2026-08-01T00:00:00Z'),
      },
      pniQuotation: null,
      objects: [{ data: { name: 'DEWI SAMUDRA XXI' } }],
    };

    beforeEach(() => {
      prismaMock.policy.findFirst.mockResolvedValue({
        id: 'policy-1',
        policyNumber: '0306.26.017.2.00005-0/00',
        periodStart: new Date('2026-07-13T00:00:00Z'),
        periodEnd: new Date('2026-08-13T00:00:00Z'),
        quotation,
      });
      prismaMock.policyParticipant.findFirst.mockResolvedValue({
        insuranceCompany: { name: 'Askrindo' },
      });
    });

    it('prefills the form from the policy and quotation', async () => {
      const draft = await service.draft('rfi-1');

      expect(draft).toMatchObject({
        invoiceNumber: '001/07-26/PPMI/FIN/MC',
        paymentTermDays: 14,
        currency: 'IDR',
        insuranceTypeLabel: 'CARGO',
        billToName: 'PT. Kertas Nusantara',
        coverName: 'Askrindo',
        bankId: 'bank-1',
        paymentDetail: 'FULL PAYMENT',
        balanceDue: '42950195.25',
      });
      expect(draft.items[0]).toMatchObject({
        description: 'DEWI SAMUDRA XXI',
        policyNumber: '0306.26.017.2.00005-0/00',
        voyageFrom: 'Tanjung Perak',
        subjectInterest: 'As Per List',
        total: '42950195.25',
      });
      expect(draft.items[0].sailingStart?.toISOString()).toBe(
        '2026-07-13T00:00:00.000Z',
      );
      expect(draft.dueDate.getTime() - draft.issueDate.getTime()).toBe(
        14 * 86_400_000,
      );
    });

    it('falls back to IDR, P&I vessel name and the quotation interest', async () => {
      prismaMock.policy.findFirst.mockResolvedValue({
        id: 'policy-1',
        policyNumber: 'P',
        periodStart: null,
        periodEnd: null,
        quotation: {
          ...quotation,
          sumInsuredCurrency: 'EUR',
          cargoQuotation: null,
          pniQuotation: { vessels: [{ name: 'KAIROS JAYA' }] },
        },
      });

      const draft = await service.draft('rfi-1');
      expect(draft.currency).toBe('IDR');
      expect(draft.items[0]).toMatchObject({
        description: 'KAIROS JAYA',
        subjectInterest: 'Coal',
        sailingStart: null,
      });
    });

    it('refuses when the invoice without a vessel already exists', async () => {
      prismaMock.invoice.findMany.mockResolvedValue([
        { id: 'inv-1', invoiceNumber: '001', vesselId: null, vesselName: null },
      ]);
      await expect(service.draft('rfi-1')).rejects.toThrow(
        /without a vessel already exists/,
      );
    });
  });

  describe('update', () => {
    const existing = {
      id: 'inv-1',
      invoiceNumber: '001/07-26/PPMI/FIN/MC',
      currency: 'IDR',
      issueDate: new Date('2026-07-20T00:00:00Z'),
      paymentTermDays: 14,
      discount: new Prisma.Decimal(0),
      stampDutyPolicyCost: new Prisma.Decimal(150000),
      items: [
        {
          description: 'A',
          sumInsured: new Prisma.Decimal('1000'),
          rate: new Prisma.Decimal('0.1'),
          total: new Prisma.Decimal('1.00'),
        },
      ],
    };

    beforeEach(() => {
      prismaMock.invoice.findFirst.mockResolvedValue(existing);
      prismaMock.incomingPayment.count.mockResolvedValue(0);
      prismaMock.invoice.update.mockResolvedValue({
        id: 'inv-1',
        invoiceNumber: existing.invoiceNumber,
      });
    });

    it('refuses once a payment exists', async () => {
      prismaMock.incomingPayment.count.mockResolvedValue(1);
      await expect(
        service.update('inv-1', updateInvoiceSchema.parse({}), actor),
      ).rejects.toThrow(/payments/);
    });

    it('replaces items and recomputes the totals', async () => {
      await service.update(
        'inv-1',
        updateInvoiceSchema.parse({
          items: [{ description: 'B', total: '200.50' }],
          discount: '0.50',
        }),
        actor,
      );

      expect(prismaMock.invoiceItem.updateMany).toHaveBeenCalled();
      expect(
        prismaMock.invoiceItem.createMany.mock.calls[0][0].data[0],
      ).toMatchObject({
        invoiceId: 'inv-1',
        description: 'B',
        total: '200.50',
      });
      expect(prismaMock.invoice.update.mock.calls[0][0].data).toMatchObject({
        grossPremium: '200.50',
        nettPremium: '200.00',
        balanceDue: '150200.00',
        grandTotal: '150200.00',
      });
    });

    it('recomputes from the stored items when only a discount changes', async () => {
      await service.update(
        'inv-1',
        updateInvoiceSchema.parse({ discount: '0.25' }),
        actor,
      );

      expect(prismaMock.invoiceItem.createMany).not.toHaveBeenCalled();
      expect(prismaMock.invoice.update.mock.calls[0][0].data).toMatchObject({
        grossPremium: '1.00',
        nettPremium: '0.75',
        balanceDue: '150000.75',
      });
    });

    it('recomputes the due date when the term changes', async () => {
      await service.update(
        'inv-1',
        updateInvoiceSchema.parse({ paymentTermDays: 30 }),
        actor,
      );
      expect(
        prismaMock.invoice.update.mock.calls[0][0].data.dueDate.toISOString(),
      ).toBe('2026-08-19T00:00:00.000Z');
    });

    it('rejects a number used by another invoice', async () => {
      prismaMock.invoice.findFirst
        .mockResolvedValueOnce(existing)
        .mockResolvedValueOnce({ id: 'other' });
      await expect(
        service.update(
          'inv-1',
          updateInvoiceSchema.parse({ invoiceNumber: '002/07-26/PPMI/FIN/MC' }),
          actor,
        ),
      ).rejects.toThrow(/already used/);
    });
  });

  describe('get', () => {
    it('adds a payment summary from PAID payments', async () => {
      prismaMock.invoice.findFirst.mockResolvedValue({
        id: 'inv-1',
        balanceDue: new Prisma.Decimal('43100195.25'),
        items: [],
        documents: [],
        requestInvoice: { id: 'rfi-1', requestNumber: 'RFI-1', policy: {} },
      });
      prismaMock.incomingPayment.aggregate.mockResolvedValue({
        _sum: { amount: new Prisma.Decimal('10000000') },
      });

      const result = await service.get('inv-1');
      expect(result.paymentSummary).toEqual({
        balanceDue: '43100195.25',
        paidAmount: '10000000.00',
        remaining: '33100195.25',
      });
      expect(
        prismaMock.incomingPayment.aggregate.mock.calls[0][0].where,
      ).toEqual({ invoiceId: 'inv-1', deletedAt: null, status: 'PAID' });
    });

    it('returns the policy number and period beside the request', async () => {
      const policy = {
        policyNumber: 'POL-1',
        periodStart: new Date('2026-07-20'),
        periodEnd: null,
      };
      prismaMock.invoice.findFirst.mockResolvedValue({
        id: 'inv-1',
        requestInvoice: { id: 'rfi-1', requestNumber: 'RFI-1', policy },
      });
      prismaMock.incomingPayment.aggregate.mockResolvedValue({
        _sum: { amount: null },
      });

      const result = await service.get('inv-1');
      expect(result.policy).toEqual(policy);
      expect(result.requestInvoice).toEqual({
        id: 'rfi-1',
        requestNumber: 'RFI-1',
      });
    });

    it('throws for a missing invoice', async () => {
      prismaMock.invoice.findFirst.mockResolvedValue(null);
      await expect(service.get('x')).rejects.toThrow(NotFoundException);
    });
  });

  describe('list', () => {
    it('applies filters and paginates', async () => {
      prismaMock.invoice.findMany.mockResolvedValue([]);
      prismaMock.invoice.count.mockResolvedValue(0);

      const result = await service.list({
        status: 'UNPAID',
        currency: 'USD',
        q: '007',
        page: 2,
        limit: 10,
      });

      const args = prismaMock.invoice.findMany.mock.calls[0][0];
      expect(args.where).toMatchObject({
        deletedAt: null,
        status: 'UNPAID',
        currency: 'USD',
        invoiceNumber: { contains: '007', mode: 'insensitive' },
      });
      expect(args.skip).toBe(10);
      expect(result).toMatchObject({ total: 0, page: 2, limit: 10 });
    });
  });
  describe('invoice per vessel', () => {
    const sample = createInvoiceSchema.parse({
      ...body,
      items: [{ description: 'X', total: '100' }],
    });
    const master = (id: string, name: string) => ({
      id,
      name,
      deletedAt: null,
    });
    // A P&I fleet: two vessels linked to the master, one typed by hand.
    const fleetQuotation = {
      insuranceTypeId: 'type-1',
      pniQuotation: {
        vessels: [
          { name: 'Kairos jaya', vessel: master('v-1', 'KAIROS JAYA') },
          { name: 'Dewi Samudra', vessel: master('v-2', 'DEWI SAMUDRA XXI') },
          { name: 'Tug Unlisted', vessel: null },
        ],
      },
      objects: [],
    };

    beforeEach(() => {
      prismaMock.policy.findFirst.mockResolvedValue({
        quotation: fleetQuotation,
      });
      prismaMock.vessel.findFirst.mockImplementation(async ({ where }) =>
        ['v-1', 'v-2', 'v-9'].includes(where.id)
          ? { id: where.id, name: `MASTER ${where.id}` }
          : null,
      );
    });

    it('copies the vessel name from the master and ignores a typed name', async () => {
      await service.create(
        'rfi-1',
        { ...sample, vesselId: 'v-2', vesselName: 'typed name' },
        actor,
      );

      expect(prismaMock.invoice.create.mock.calls[0][0].data).toMatchObject({
        vesselId: 'v-2',
        vesselName: 'MASTER v-2',
      });
    });

    it('checks the vessel slot inside the transaction after locking the request', async () => {
      await service.create('rfi-1', { ...sample, vesselId: 'v-1' }, actor);

      expect(prismaMock.requestInvoice.updateMany).toHaveBeenCalledWith({
        where: { id: 'rfi-1' },
        data: { updatedAt: expect.any(Date) },
      });
      const slotCheck = prismaMock.invoice.findFirst.mock.calls.find(
        ([args]) => args.where.requestInvoiceId === 'rfi-1',
      );
      expect(slotCheck?.[0].where).toEqual({
        requestInvoiceId: 'rfi-1',
        deletedAt: null,
        vesselId: 'v-1',
      });
      expect(
        prismaMock.requestInvoice.updateMany.mock.invocationCallOrder[0],
      ).toBeLessThan(prismaMock.invoice.create.mock.invocationCallOrder[0]);
    });

    it('refuses a second invoice for the same vessel', async () => {
      prismaMock.invoice.findFirst.mockResolvedValue({ invoiceNumber: '001' });
      await expect(
        service.create('rfi-1', { ...sample, vesselId: 'v-1' }, actor),
      ).rejects.toThrow(/already exists for this vessel/);
      expect(prismaMock.invoice.create).not.toHaveBeenCalled();
    });

    it('allows another vessel of the same request', async () => {
      // The slot query only finds an invoice for v-1.
      prismaMock.invoice.findFirst.mockImplementation(async ({ where }) =>
        where.vesselId === 'v-1' ? { invoiceNumber: '001' } : null,
      );
      const result = await service.create(
        'rfi-1',
        { ...sample, vesselId: 'v-2' },
        actor,
      );
      expect(result.id).toBe('inv-1');
    });

    it('refuses an unknown vessel and one outside the quotation', async () => {
      await expect(
        service.create('rfi-1', { ...sample, vesselId: 'nope' }, actor),
      ).rejects.toThrow('Vessel not found');
      await expect(
        service.create('rfi-1', { ...sample, vesselId: 'v-9' }, actor),
      ).rejects.toThrow(/not part of the quotation/);
    });

    it('accepts any master vessel when the quotation links none', async () => {
      prismaMock.policy.findFirst.mockResolvedValue({
        quotation: {
          insuranceTypeId: 'type-1',
          pniQuotation: null,
          objects: [{ data: { name: 'Coal barge' }, vessel: null }],
        },
      });
      await service.create('rfi-1', { ...sample, vesselId: 'v-9' }, actor);
      expect(prismaMock.invoice.create.mock.calls[0][0].data.vesselId).toBe(
        'v-9',
      );
    });

    it('keeps a typed name on an invoice without a vessel', async () => {
      await service.create(
        'rfi-1',
        { ...sample, vesselId: null, vesselName: 'TB HARAPAN' },
        actor,
      );
      expect(prismaMock.invoice.create.mock.calls[0][0].data).toMatchObject({
        vesselId: null,
        vesselName: 'TB HARAPAN',
      });
      expect(prismaMock.vessel.findFirst).not.toHaveBeenCalled();
    });

    it('keeps the number retry working with a vessel', async () => {
      prismaMock.invoice.create
        .mockRejectedValueOnce({ code: 'P2002' })
        .mockImplementationOnce(async (args) => ({
          id: 'inv-2',
          invoiceNumber: args.data.invoiceNumber,
        }));
      const result = await service.create(
        'rfi-1',
        { ...sample, vesselId: 'v-1' },
        actor,
      );
      expect(result.id).toBe('inv-2');
      expect(prismaMock.requestInvoice.updateMany).toHaveBeenCalledTimes(2);
    });

    describe('update', () => {
      const existing = {
        id: 'inv-1',
        requestInvoiceId: 'rfi-1',
        invoiceNumber: '001',
        currency: 'IDR',
        vesselId: 'v-1',
        vesselName: 'KAIROS JAYA',
        items: [{ description: 'A', total: new Prisma.Decimal('1.00') }],
      };

      beforeEach(() => {
        prismaMock.invoice.findFirst.mockReset();
        prismaMock.invoice.findFirst
          .mockResolvedValueOnce(existing)
          .mockResolvedValue(null);
        prismaMock.incomingPayment.count.mockResolvedValue(0);
        prismaMock.invoice.update.mockResolvedValue({
          id: 'inv-1',
          invoiceNumber: '001',
        });
      });

      it('moves the invoice to another vessel of the quotation', async () => {
        await service.update(
          'inv-1',
          updateInvoiceSchema.parse({ vesselId: 'v-2' }),
          actor,
        );

        expect(prismaMock.invoice.findFirst.mock.calls[1][0].where).toEqual({
          requestInvoiceId: 'rfi-1',
          deletedAt: null,
          vesselId: 'v-2',
          id: { not: 'inv-1' },
        });
        expect(prismaMock.invoice.update.mock.calls[0][0].data).toMatchObject({
          vesselId: 'v-2',
          vesselName: 'MASTER v-2',
        });
      });

      it('refuses a vessel that already has another invoice', async () => {
        prismaMock.invoice.findFirst
          .mockReset()
          .mockResolvedValueOnce(existing)
          .mockResolvedValueOnce({ invoiceNumber: '002' });
        await expect(
          service.update(
            'inv-1',
            updateInvoiceSchema.parse({ vesselId: 'v-2' }),
            actor,
          ),
        ).rejects.toThrow(/already exists for this vessel/);
        expect(prismaMock.invoice.update).not.toHaveBeenCalled();
      });

      it('unlinks the vessel with null', async () => {
        await service.update(
          'inv-1',
          updateInvoiceSchema.parse({ vesselId: null, vesselName: 'X' }),
          actor,
        );
        expect(prismaMock.invoice.update.mock.calls[0][0].data).toMatchObject({
          vesselId: null,
          vesselName: 'X',
        });
      });

      it('ignores a typed name while the invoice is linked to a vessel', async () => {
        await service.update(
          'inv-1',
          updateInvoiceSchema.parse({ vesselName: 'typed' }),
          actor,
        );
        const data = prismaMock.invoice.update.mock.calls[0][0].data;
        expect(data).not.toHaveProperty('vesselName');
        expect(prismaMock.requestInvoice.updateMany).not.toHaveBeenCalled();
      });
    });

    describe('draft', () => {
      beforeEach(() => {
        prismaMock.policy.findFirst.mockResolvedValue({
          id: 'policy-1',
          policyNumber: 'P',
          periodStart: null,
          periodEnd: null,
          quotation: {
            ...fleetQuotation,
            id: 'q-1',
            interest: 'Hull',
            sumInsured: null,
            sumInsuredCurrency: 'IDR',
            rate: null,
            client: { name: 'PT. Kertas Nusantara', address: null },
            insuranceType: { code: 'PNI' },
            cargoQuotation: null,
          },
        });
        prismaMock.policyParticipant.findFirst.mockResolvedValue(null);
        prismaMock.invoice.findMany.mockResolvedValue([
          {
            id: 'inv-1',
            invoiceNumber: '001',
            vesselId: 'v-1',
            vesselName: 'KAIROS JAYA',
          },
        ]);
      });

      it('lists the vessels and picks the first one without an invoice', async () => {
        const draft = await service.draft('rfi-1');

        expect(draft.vessels).toEqual([
          {
            vesselId: 'v-1',
            name: 'KAIROS JAYA',
            invoiceId: 'inv-1',
            invoiceNumber: '001',
          },
          {
            vesselId: 'v-2',
            name: 'DEWI SAMUDRA XXI',
            invoiceId: null,
            invoiceNumber: null,
          },
          {
            vesselId: null,
            name: 'Tug Unlisted',
            invoiceId: null,
            invoiceNumber: null,
          },
        ]);
        expect(draft).toMatchObject({
          vesselId: 'v-2',
          vesselName: 'DEWI SAMUDRA XXI',
        });
        expect(draft.items[0].description).toBe('DEWI SAMUDRA XXI');
      });

      it('uses the vessel asked for, from the master', async () => {
        const draft = await service.draft('rfi-1', { vesselId: 'v-2' });
        expect(draft).toMatchObject({
          vesselId: 'v-2',
          vesselName: 'MASTER v-2',
        });
        expect(draft.items[0].description).toBe('MASTER v-2');
      });

      it('refuses only the vessel that already has an invoice', async () => {
        await expect(
          service.draft('rfi-1', { vesselId: 'v-1' }),
        ).rejects.toThrow(/already exists for this vessel/);
        await expect(
          service.draft('rfi-1', { vesselId: 'v-9' }),
        ).rejects.toThrow(/not part of the quotation/);
      });

      it('falls back to the invoice without a vessel when every linked vessel is invoiced', async () => {
        prismaMock.invoice.findMany.mockResolvedValue([
          { id: 'a', invoiceNumber: '001', vesselId: 'v-1', vesselName: null },
          { id: 'b', invoiceNumber: '002', vesselId: 'v-2', vesselName: null },
        ]);
        const draft = await service.draft('rfi-1');
        expect(draft).toMatchObject({
          vesselId: null,
          vesselName: 'Tug Unlisted',
        });
      });
    });
  });

  describe('installments on the detail', () => {
    it('returns the schedule with what is paid, oldest first', async () => {
      prismaMock.invoice.findFirst.mockResolvedValue({
        id: 'inv-1',
        balanceDue: new Prisma.Decimal('300'),
        installments: [
          {
            id: 'i-1',
            installmentOrder: 1,
            dueDate: new Date('2020-01-01T00:00:00Z'),
            amount: new Prisma.Decimal('100'),
            notes: null,
          },
          {
            id: 'i-2',
            installmentOrder: 2,
            dueDate: new Date('2020-02-01T00:00:00Z'),
            amount: new Prisma.Decimal('200'),
            notes: null,
          },
        ],
        requestInvoice: { id: 'rfi-1', requestNumber: 'RFI-1', policy: null },
      });
      prismaMock.incomingPayment.aggregate.mockResolvedValue({
        _sum: { amount: new Prisma.Decimal('150') },
      });

      const result = await service.get('inv-1');
      expect(result.installments).toMatchObject([
        { id: 'i-1', amount: '100.00', paidAmount: '100.00', status: 'PAID' },
        {
          id: 'i-2',
          amount: '200.00',
          paidAmount: '50.00',
          outstanding: '150.00',
          status: 'PARTIALLY_PAID',
          isOverdue: true,
        },
      ]);
    });

    it('returns an empty list without a schedule', async () => {
      prismaMock.invoice.findFirst.mockResolvedValue({
        id: 'inv-1',
        installments: [],
        requestInvoice: { id: 'rfi-1', requestNumber: 'RFI-1', policy: null },
      });
      prismaMock.incomingPayment.aggregate.mockResolvedValue({
        _sum: { amount: null },
      });
      expect((await service.get('inv-1')).installments).toEqual([]);
    });
  });

  it('filters the list by vessel', async () => {
    prismaMock.invoice.findMany.mockResolvedValue([]);
    await service.list({ vesselId: 'v-1', page: 1, limit: 50 });
    expect(prismaMock.invoice.findMany.mock.calls[0][0].where).toMatchObject({
      vesselId: 'v-1',
    });
  });
});

describe('invoice schemas', () => {
  const base = {
    issueDate: '2026-07-20',
    currency: 'IDR',
    billToName: 'X',
    items: [{ description: 'A' }],
  };

  it('requires at least one item with a description', () => {
    expect(createInvoiceSchema.safeParse({ ...base, items: [] }).success).toBe(
      false,
    );
    expect(
      createInvoiceSchema.safeParse({ ...base, items: [{}] }).success,
    ).toBe(false);
  });

  it('rejects negative amounts and too many decimals', () => {
    const withItem = (item: object) =>
      createInvoiceSchema.safeParse({
        ...base,
        items: [{ description: 'A', ...item }],
      }).success;

    expect(withItem({ sumInsured: -1 })).toBe(false);
    expect(withItem({ total: '1.234' })).toBe(false);
    expect(withItem({ rate: '0.12345' })).toBe(false);
    expect(withItem({ rate: '0.1234', total: '10.55' })).toBe(true);
    expect(
      createInvoiceSchema.safeParse({ ...base, discount: '-5' }).success,
    ).toBe(false);
    expect(
      createInvoiceSchema.safeParse({ ...base, currency: 'EUR' }).success,
    ).toBe(false);
  });

  it('defaults the payment term to 14 days', () => {
    expect(createInvoiceSchema.parse(base).paymentTermDays).toBe(14);
  });
});

describe('installment schemas', () => {
  const row = (dueDate: string, amount: unknown) => ({ dueDate, amount });

  it('accepts one to four installments with due dates not going back', () => {
    expect(
      replaceInstallmentsSchema.safeParse({
        installments: [row('2026-01-01', 100), row('2026-01-01', '50.25')],
      }).success,
    ).toBe(true);
    expect(
      replaceInstallmentsSchema.safeParse({ installments: [] }).success,
    ).toBe(false);
    expect(
      replaceInstallmentsSchema.safeParse({
        installments: Array.from({ length: 5 }, () => row('2026-01-01', 1)),
      }).success,
    ).toBe(false);
  });

  it('rejects a due date before the previous one', () => {
    const result = replaceInstallmentsSchema.safeParse({
      installments: [row('2026-02-01', 1), row('2026-01-01', 1)],
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0].path).toEqual([
      'installments',
      1,
      'dueDate',
    ]);
  });

  it('requires amounts above zero with at most two decimals', () => {
    const one = (amount: unknown) =>
      replaceInstallmentsSchema.safeParse({
        installments: [row('2026-01-01', amount)],
      }).success;
    expect(one(0)).toBe(false);
    expect(one('0.00')).toBe(false);
    expect(one(-1)).toBe(false);
    expect(one('1.234')).toBe(false);
    expect(one('0.01')).toBe(true);
  });

  it('limits a generated schedule to four installments', () => {
    expect(generateInstallmentsSchema.safeParse({ count: 4 }).success).toBe(
      true,
    );
    expect(generateInstallmentsSchema.safeParse({ count: 5 }).success).toBe(
      false,
    );
    expect(generateInstallmentsSchema.safeParse({ count: 0 }).success).toBe(
      false,
    );
  });
});
