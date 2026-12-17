import { PrismaService } from '../common/services/prisma.service';
import { Prisma } from '../generated/prisma/client';
import { allocateInstallments } from '../invoices/installment-schedule';

const Decimal = Prisma.Decimal;
type Amount = Prisma.Decimal | string | number | null | undefined;

const toDecimal = (value: Amount) =>
  value === null || value === undefined ? new Decimal(0) : new Decimal(value);

/** Outgoing payments created before a currency was stored are in IDR. */
export const DEFAULT_DUE_CURRENCY = 'IDR';

export const DUE_KINDS = ['INCOMING', 'OUTGOING', 'GENERAL'] as const;
export type DueKind = (typeof DUE_KINDS)[number];

export type DueSourceType =
  | 'INVOICE_INSTALLMENT'
  | 'INVOICE'
  | 'OUTGOING_INSTALLMENT'
  | 'VOUCHER';

/** Half-open range of instants: gte <= dueDate < lt. Either side optional. */
export type DueRange = { gte?: Date; lt?: Date };

export type DueQuery = {
  range: DueRange;
  currency?: string;
};

export type IncomingReference = {
  invoiceId: string;
  invoiceNumber: string;
  vesselName: string | null;
};

export type OutgoingReference = {
  outgoingPaymentId: string;
  policyNumber: string | null;
  insuranceCompanyName: string;
  quotationNumber: string | null;
};

export type GeneralReference = {
  voucherId: string;
  voucherNumber: string;
  description: string | null;
};

/** One open (not fully paid) payment obligation with a due date. */
export type DueItem = {
  kind: DueKind;
  sourceType: DueSourceType;
  sourceId: string;
  dueDate: Date;
  currency: string;
  amount: string;
  outstanding: string;
  installmentOrder: number | null;
  counterparty: string | null;
  reference: IncomingReference | OutgoingReference | GeneralReference;
};

const dueDateFilter = (range: DueRange) => ({
  ...(range.gte && { gte: range.gte }),
  ...(range.lt && { lt: range.lt }),
});

const hasRange = (range: DueRange) => Boolean(range.gte || range.lt);

export const inDueRange = (date: Date, range: DueRange) =>
  (!range.gte || date.getTime() >= range.gte.getTime()) &&
  (!range.lt || date.getTime() < range.lt.getTime());

/**
 * Money still owed by the insured. An invoice with a schedule yields one item
 * per installment that is not fully paid (PAID incoming payments applied
 * oldest installment first). An invoice without a schedule yields one item on
 * its own due date for balanceDue minus what was paid.
 */
export async function findIncomingDue(
  prisma: PrismaService,
  query: DueQuery,
): Promise<DueItem[]> {
  const dueDate = dueDateFilter(query.range);
  const invoices = await prisma.invoice.findMany({
    where: {
      deletedAt: null,
      status: { not: 'PAID' },
      ...(query.currency && { currency: query.currency }),
      OR: [
        {
          installments: {
            some: {
              deletedAt: null,
              ...(hasRange(query.range) && { dueDate }),
            },
          },
        },
        {
          installments: { none: { deletedAt: null } },
          dueDate: { not: null, ...dueDate },
        },
      ],
    },
    select: {
      id: true,
      invoiceNumber: true,
      billToName: true,
      vesselName: true,
      currency: true,
      balanceDue: true,
      dueDate: true,
      installments: {
        where: { deletedAt: null },
        orderBy: { installmentOrder: 'asc' },
        select: {
          id: true,
          installmentOrder: true,
          dueDate: true,
          amount: true,
        },
      },
    },
  });
  if (invoices.length === 0) return [];

  const sums = await prisma.incomingPayment.groupBy({
    by: ['invoiceId'],
    where: {
      invoiceId: { in: invoices.map((invoice) => invoice.id) },
      deletedAt: null,
      status: 'PAID',
    },
    _sum: { amount: true },
  });
  const paidByInvoice = new Map(
    sums.map((sum) => [sum.invoiceId, toDecimal(sum._sum.amount)]),
  );

  const items: DueItem[] = [];
  for (const invoice of invoices) {
    const paid = paidByInvoice.get(invoice.id) ?? new Decimal(0);
    const reference: IncomingReference = {
      invoiceId: invoice.id,
      invoiceNumber: invoice.invoiceNumber,
      vesselName: invoice.vesselName,
    };

    if (invoice.installments.length > 0) {
      // isOverdue from the helper is not used: callers judge it themselves.
      const allocated = allocateInstallments(
        invoice.installments,
        paid,
        new Date(0),
      );
      for (const installment of allocated) {
        if (
          !toDecimal(installment.outstanding).gt(0) ||
          !inDueRange(installment.dueDate, query.range)
        ) {
          continue;
        }
        items.push({
          kind: 'INCOMING',
          sourceType: 'INVOICE_INSTALLMENT',
          sourceId: installment.id,
          dueDate: installment.dueDate,
          currency: invoice.currency,
          amount: toDecimal(installment.amount).toFixed(2),
          outstanding: installment.outstanding,
          installmentOrder: installment.installmentOrder,
          counterparty: invoice.billToName,
          reference,
        });
      }
      continue;
    }

    const outstanding = toDecimal(invoice.balanceDue).minus(paid);
    if (
      !invoice.dueDate ||
      !outstanding.gt(0) ||
      !inDueRange(invoice.dueDate, query.range)
    ) {
      continue;
    }
    items.push({
      kind: 'INCOMING',
      sourceType: 'INVOICE',
      sourceId: invoice.id,
      dueDate: invoice.dueDate,
      currency: invoice.currency,
      amount: toDecimal(invoice.balanceDue).toFixed(2),
      outstanding: outstanding.toFixed(2),
      installmentOrder: null,
      counterparty: invoice.billToName,
      reference,
    });
  }
  return items;
}

/** Planned (not yet paid) installments to insurers that have a due date. */
export async function findOutgoingDue(
  prisma: PrismaService,
  query: DueQuery,
): Promise<DueItem[]> {
  const currencyFilter = query.currency
    ? query.currency === DEFAULT_DUE_CURRENCY
      ? { OR: [{ currency: query.currency }, { currency: null }] }
      : { currency: query.currency }
    : {};

  const installments = await prisma.outgoingInstallment.findMany({
    where: {
      deletedAt: null,
      paymentDate: null,
      amount: { gt: 0 },
      dueDate: { not: null, ...dueDateFilter(query.range) },
      outgoingPayment: { deletedAt: null, ...currencyFilter },
    },
    select: {
      id: true,
      installmentOrder: true,
      amount: true,
      dueDate: true,
      outgoingPaymentId: true,
      outgoingPayment: {
        select: {
          currency: true,
          policyParticipant: {
            select: {
              insuranceCompany: { select: { name: true } },
              policy: { select: { policyNumber: true } },
              quotation: {
                select: {
                  quotationNumber: true,
                  policy: { select: { policyNumber: true } },
                },
              },
            },
          },
        },
      },
    },
  });

  return installments.map((installment) => {
    const payment = installment.outgoingPayment;
    const participant = payment.policyParticipant;
    const amount = toDecimal(installment.amount).toFixed(2);
    return {
      kind: 'OUTGOING',
      sourceType: 'OUTGOING_INSTALLMENT',
      sourceId: installment.id,
      dueDate: installment.dueDate!,
      currency: payment.currency ?? DEFAULT_DUE_CURRENCY,
      amount,
      outstanding: amount,
      installmentOrder: installment.installmentOrder,
      counterparty: participant.insuranceCompany.name,
      reference: {
        outgoingPaymentId: installment.outgoingPaymentId,
        policyNumber:
          participant.policy?.policyNumber ??
          participant.quotation?.policy?.policyNumber ??
          null,
        insuranceCompanyName: participant.insuranceCompany.name,
        quotationNumber: participant.quotation?.quotationNumber ?? null,
      },
    };
  });
}

/** Approved general vouchers (club payments, building costs, ...) not paid yet. */
export async function findGeneralDue(
  prisma: PrismaService,
  query: DueQuery,
): Promise<DueItem[]> {
  const vouchers = await prisma.voucher.findMany({
    where: {
      deletedAt: null,
      type: 'GENERAL',
      status: 'APPROVED',
      paidAt: null,
      amount: { gt: 0 },
      dueDate: { not: null, ...dueDateFilter(query.range) },
      ...(query.currency && { currency: query.currency }),
    },
    select: {
      id: true,
      voucherNumber: true,
      dueDate: true,
      currency: true,
      amount: true,
      payee: true,
      description: true,
    },
  });

  return vouchers.map((voucher) => {
    const amount = toDecimal(voucher.amount).toFixed(2);
    return {
      kind: 'GENERAL',
      sourceType: 'VOUCHER',
      sourceId: voucher.id,
      dueDate: voucher.dueDate!,
      currency: voucher.currency,
      amount,
      outstanding: amount,
      installmentOrder: null,
      counterparty: voucher.payee,
      reference: {
        voucherId: voucher.id,
        voucherNumber: voucher.voucherNumber,
        description: voucher.description,
      },
    };
  });
}

export const DUE_COLLECTORS: Record<
  DueKind,
  (prisma: PrismaService, query: DueQuery) => Promise<DueItem[]>
> = {
  INCOMING: findIncomingDue,
  OUTGOING: findOutgoingDue,
  GENERAL: findGeneralDue,
};
