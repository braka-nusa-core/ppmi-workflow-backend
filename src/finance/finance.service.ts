import { Injectable } from '@nestjs/common';
import { PrismaService } from '../common/services/prisma.service';
import { Prisma } from '../generated/prisma/client';
import { todayInJakarta } from '../invoices/installment-schedule';
import {
  DEFAULT_DUE_CURRENCY,
  DUE_COLLECTORS,
  DUE_KINDS,
  DueItem,
  DueRange,
} from './due-payments.query';
import {
  FINANCE_TIMEZONE,
  addDays,
  dayKey,
  daysBetween,
  jakartaDay,
  jakartaDayStart,
  startOfMonth,
  startOfNextMonth,
  startOfWeek,
} from './finance-dates';
import { DuePaymentsQuery, PaymentReportQuery } from './finance.validation';

const Decimal = Prisma.Decimal;
type Decimal = Prisma.Decimal;
type Amount = Decimal | string | number | null | undefined;

const toDecimal = (value: Amount) =>
  value === null || value === undefined ? new Decimal(0) : new Decimal(value);

/** Each list of the verification queue returns at most this many rows. */
export const VERIFICATION_QUEUE_LIMIT = 100;

type CurrencyTotals = Record<string, { total: string; count: number }>;

/** Running per-currency sums, rendered as 2-decimal strings at the end. */
class CurrencySums {
  private readonly sums = new Map<string, { total: Decimal; count: number }>();

  add(currency: string, amount: Amount) {
    const entry = this.sums.get(currency) ?? {
      total: new Decimal(0),
      count: 0,
    };
    entry.total = entry.total.plus(toDecimal(amount));
    entry.count += 1;
    this.sums.set(currency, entry);
  }

  toJSON(): CurrencyTotals {
    return Object.fromEntries(
      [...this.sums.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([currency, { total, count }]) => [
          currency,
          { total: total.toFixed(2), count },
        ]),
    );
  }
}

const later = (a?: Date, b?: Date) => (!a ? b : !b ? a : a > b ? a : b);
const earlier = (a?: Date, b?: Date) => (!a ? b : !b ? a : a < b ? a : b);

@Injectable()
export class FinanceService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Open payment obligations (from the insured, to insurers, general
   * vouchers) sorted by due date. Overdue means the due date is before today
   * in Asia/Jakarta and money is still outstanding.
   */
  async duePayments(query: DuePaymentsQuery, now = new Date()) {
    const today = todayInJakarta(now);
    const todayStart = jakartaDayStart(today);

    let range: DueRange = {
      gte: query.from && jakartaDayStart(query.from),
      lt: query.to && jakartaDayStart(addDays(query.to, 1)),
    };
    if (query.status === 'OVERDUE') {
      range = { ...range, lt: earlier(range.lt, todayStart) };
    } else if (query.status === 'UPCOMING') {
      range = { ...range, gte: later(range.gte, todayStart) };
    }
    const empty = Boolean(range.gte && range.lt && range.gte >= range.lt);

    const kinds = query.kind ? [query.kind] : [...DUE_KINDS];
    const lists = empty
      ? []
      : await Promise.all(
          kinds.map((kind) =>
            DUE_COLLECTORS[kind](this.prisma, {
              range,
              currency: query.currency,
            }),
          ),
        );

    const rows = lists
      .flat()
      .map((item) => this.withOverdue(item, today))
      .sort(
        (a, b) =>
          a.dueDate.getTime() - b.dueDate.getTime() ||
          DUE_KINDS.indexOf(a.kind) - DUE_KINDS.indexOf(b.kind) ||
          a.sourceId.localeCompare(b.sourceId),
      );

    const totals = new Map<
      string,
      { outstanding: Decimal; overdue: Decimal; count: number }
    >();
    for (const row of rows) {
      const entry = totals.get(row.currency) ?? {
        outstanding: new Decimal(0),
        overdue: new Decimal(0),
        count: 0,
      };
      entry.outstanding = entry.outstanding.plus(row.outstanding);
      if (row.isOverdue) entry.overdue = entry.overdue.plus(row.outstanding);
      entry.count += 1;
      totals.set(row.currency, entry);
    }

    const start = (query.page - 1) * query.limit;
    return {
      items: rows.slice(start, start + query.limit),
      total: rows.length,
      page: query.page,
      limit: query.limit,
      today: dayKey(today),
      totals: Object.fromEntries(
        [...totals.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([currency, entry]) => [
            currency,
            {
              outstanding: entry.outstanding.toFixed(2),
              overdue: entry.overdue.toFixed(2),
              count: entry.count,
            },
          ]),
      ),
    };
  }

  /**
   * Money actually moved in the range, per week (Monday to Sunday) or per
   * calendar month in Asia/Jakarta. The first and last period are cut to the
   * requested range; periods without payments are still listed.
   */
  async paymentReport(query: PaymentReportQuery) {
    const rangeStart = jakartaDayStart(query.from);
    const rangeEnd = jakartaDayStart(addDays(query.to, 1));
    const inRange = { gte: rangeStart, lt: rangeEnd };

    const periodStartOf = (day: Date) =>
      query.groupBy === 'week' ? startOfWeek(day) : startOfMonth(day);
    const nextPeriodStart = (day: Date) =>
      query.groupBy === 'week'
        ? addDays(startOfWeek(day), 7)
        : startOfNextMonth(day);

    type Period = {
      periodStart: string;
      periodEnd: string;
      incoming: CurrencySums;
      outgoing: CurrencySums;
      general: CurrencySums;
    };
    const periods = new Map<string, Period>();
    for (let day = query.from; day <= query.to; day = nextPeriodStart(day)) {
      const end = earlier(addDays(nextPeriodStart(day), -1), query.to)!;
      periods.set(dayKey(day), {
        periodStart: dayKey(day),
        periodEnd: dayKey(end),
        incoming: new CurrencySums(),
        outgoing: new CurrencySums(),
        general: new CurrencySums(),
      });
    }
    const periodOf = (instant: Date) => {
      const start = later(periodStartOf(jakartaDay(instant)), query.from)!;
      return periods.get(dayKey(start));
    };

    const [incoming, outgoing, general] = await Promise.all([
      this.prisma.incomingPayment.findMany({
        where: {
          deletedAt: null,
          status: 'PAID',
          paymentDate: inRange,
          invoice: { deletedAt: null },
        },
        select: {
          paymentDate: true,
          amount: true,
          currency: true,
          invoice: { select: { currency: true } },
        },
      }),
      this.prisma.outgoingInstallment.findMany({
        where: {
          deletedAt: null,
          paymentDate: inRange,
          outgoingPayment: { deletedAt: null },
        },
        select: {
          paymentDate: true,
          amount: true,
          outgoingPayment: { select: { currency: true } },
        },
      }),
      this.prisma.voucher.findMany({
        where: {
          deletedAt: null,
          type: { in: ['GENERAL', 'OPERATIONAL', 'PETTY_CASH'] },
          paidAt: inRange,
        },
        select: { paidAt: true, amount: true, currency: true },
      }),
    ]);

    const totals = {
      incoming: new CurrencySums(),
      outgoing: new CurrencySums(),
      general: new CurrencySums(),
    };
    const record = (
      flow: keyof typeof totals,
      instant: Date,
      currency: string,
      amount: Amount,
    ) => {
      periodOf(instant)?.[flow].add(currency, amount);
      totals[flow].add(currency, amount);
    };

    for (const payment of incoming) {
      record(
        'incoming',
        payment.paymentDate,
        payment.currency ?? payment.invoice.currency,
        payment.amount,
      );
    }
    for (const installment of outgoing) {
      record(
        'outgoing',
        installment.paymentDate!,
        installment.outgoingPayment.currency ?? DEFAULT_DUE_CURRENCY,
        installment.amount,
      );
    }
    for (const voucher of general) {
      record('general', voucher.paidAt!, voucher.currency, voucher.amount);
    }

    return {
      from: dayKey(query.from),
      to: dayKey(query.to),
      groupBy: query.groupBy,
      timezone: FINANCE_TIMEZONE,
      periods: [...periods.values()].map((period) => ({
        periodStart: period.periodStart,
        periodEnd: period.periodEnd,
        incoming: period.incoming.toJSON(),
        outgoing: period.outgoing.toJSON(),
        general: period.general.toJSON(),
      })),
      totals: {
        incoming: totals.incoming.toJSON(),
        outgoing: totals.outgoing.toJSON(),
        general: totals.general.toJSON(),
      },
    };
  }

  /** What is waiting for the Direktur, oldest first. */
  async verificationQueue() {
    const incomingWhere = {
      deletedAt: null,
      verificationStatus: 'PENDING',
      invoice: { deletedAt: null },
    } satisfies Prisma.IncomingPaymentWhereInput;
    const approvalWhere = {
      status: 'PENDING',
    } satisfies Prisma.PaymentApprovalRequestWhereInput;
    const voucherWhere = {
      deletedAt: null,
      status: 'WAITING_APPROVAL',
    } satisfies Prisma.VoucherWhereInput;
    const take = VERIFICATION_QUEUE_LIMIT;

    const [
      incomingPayments,
      approvalRequests,
      vouchers,
      incomingCount,
      approvalCount,
      voucherCount,
    ] = await Promise.all([
      this.prisma.incomingPayment.findMany({
        where: incomingWhere,
        orderBy: [{ createdAt: 'asc' }],
        take,
        select: {
          id: true,
          invoiceId: true,
          paymentDate: true,
          amount: true,
          currency: true,
          paymentMethod: true,
          receiptNumber: true,
          proofOfPaymentUrl: true,
          status: true,
          recordedById: true,
          createdAt: true,
          invoice: {
            select: { invoiceNumber: true, billToName: true, currency: true },
          },
        },
      }),
      this.prisma.paymentApprovalRequest.findMany({
        where: approvalWhere,
        orderBy: [{ createdAt: 'asc' }],
        take,
        select: {
          id: true,
          action: true,
          status: true,
          reason: true,
          requestedById: true,
          createdAt: true,
          incomingPaymentId: true,
          outgoingInstallmentId: true,
          incomingPayment: {
            select: {
              receiptNumber: true,
              amount: true,
              currency: true,
              paymentDate: true,
              invoiceId: true,
              invoice: { select: { invoiceNumber: true } },
            },
          },
          outgoingInstallment: {
            select: {
              installmentOrder: true,
              amount: true,
              paymentDate: true,
              outgoingPayment: {
                select: {
                  id: true,
                  currency: true,
                  policyParticipant: {
                    select: { insuranceCompany: { select: { name: true } } },
                  },
                },
              },
            },
          },
        },
      }),
      this.prisma.voucher.findMany({
        where: voucherWhere,
        orderBy: [{ submittedAt: 'asc' }, { createdAt: 'asc' }],
        take,
        select: {
          id: true,
          voucherNumber: true,
          type: true,
          status: true,
          voucherDate: true,
          dueDate: true,
          currency: true,
          amount: true,
          payee: true,
          description: true,
          invoiceId: true,
          outgoingPaymentId: true,
          createdById: true,
          submittedAt: true,
        },
      }),
      this.prisma.incomingPayment.count({ where: incomingWhere }),
      this.prisma.paymentApprovalRequest.count({ where: approvalWhere }),
      this.prisma.voucher.count({ where: voucherWhere }),
    ]);

    return {
      incomingPayments: incomingPayments.map(({ invoice, ...payment }) => ({
        ...payment,
        currency: payment.currency ?? invoice.currency,
        amount: toDecimal(payment.amount).toFixed(2),
        invoiceNumber: invoice.invoiceNumber,
        billToName: invoice.billToName,
      })),
      approvalRequests: approvalRequests.map((request) => ({
        ...request,
        incomingPayment: request.incomingPayment && {
          ...request.incomingPayment,
          amount: toDecimal(request.incomingPayment.amount).toFixed(2),
        },
        outgoingInstallment: request.outgoingInstallment && {
          installmentOrder: request.outgoingInstallment.installmentOrder,
          amount: toDecimal(request.outgoingInstallment.amount).toFixed(2),
          paymentDate: request.outgoingInstallment.paymentDate,
          outgoingPaymentId: request.outgoingInstallment.outgoingPayment.id,
          currency:
            request.outgoingInstallment.outgoingPayment.currency ??
            DEFAULT_DUE_CURRENCY,
          insuranceCompanyName:
            request.outgoingInstallment.outgoingPayment.policyParticipant
              .insuranceCompany.name,
        },
      })),
      vouchers: vouchers.map((voucher) => ({
        ...voucher,
        amount: toDecimal(voucher.amount).toFixed(2),
      })),
      counts: {
        incomingPayments: incomingCount,
        approvalRequests: approvalCount,
        vouchers: voucherCount,
      },
      limit: VERIFICATION_QUEUE_LIMIT,
    };
  }

  private withOverdue(item: DueItem, today: Date) {
    const daysLate = daysBetween(jakartaDay(item.dueDate), today);
    return {
      ...item,
      isOverdue: daysLate > 0,
      daysOverdue: Math.max(daysLate, 0),
    };
  }
}
