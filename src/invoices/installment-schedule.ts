import { Prisma } from '../generated/prisma/client';

type Decimal = Prisma.Decimal;
const Decimal = Prisma.Decimal;
type Amount = Decimal | string | number | null | undefined;

/** PPMI allows at most four installments for one payment. */
export const MAX_INSTALLMENTS = 4;

export type InstallmentState = 'PAID' | 'PARTIALLY_PAID' | 'UNPAID';

export type ScheduledInstallment = {
  installmentOrder: number;
  dueDate: Date;
  amount: Amount;
};

export type AllocatedInstallment<T> = T & {
  paidAmount: string;
  outstanding: string;
  status: InstallmentState;
  isOverdue: boolean;
};

const toDecimal = (value: Amount) =>
  value === null || value === undefined ? new Decimal(0) : new Decimal(value);

/**
 * Works out how far each planned installment is paid. The money received so
 * far (`paidTotal`) is applied to the installments in order, oldest first.
 * An installment is overdue when it is not fully paid and its due date is
 * before `today` (pass the calendar date, e.g. today in Asia/Jakarta).
 */
export function allocateInstallments<T extends ScheduledInstallment>(
  installments: T[],
  paidTotal: Amount,
  today: Date,
): AllocatedInstallment<T>[] {
  const ordered = [...installments].sort(
    (a, b) =>
      a.installmentOrder - b.installmentOrder ||
      a.dueDate.getTime() - b.dueDate.getTime(),
  );

  let left = Decimal.max(toDecimal(paidTotal), 0);
  return ordered.map((installment) => {
    const amount = toDecimal(installment.amount);
    const paid = Decimal.min(amount, left);
    left = left.minus(paid);
    const outstanding = amount.minus(paid);

    const status: InstallmentState = outstanding.lte(0)
      ? 'PAID'
      : paid.gt(0)
        ? 'PARTIALLY_PAID'
        : 'UNPAID';

    return {
      ...installment,
      paidAmount: paid.toFixed(2),
      outstanding: outstanding.toFixed(2),
      status,
      isOverdue:
        status !== 'PAID' && installment.dueDate.getTime() < today.getTime(),
    };
  });
}

/**
 * A default schedule: `count` installments one month apart from `startDate`,
 * the total split evenly with the rounding remainder on the last one.
 * A start on the 31st falls back to the last day of shorter months.
 */
export function buildMonthlySchedule(
  total: Amount,
  count: number,
  startDate: Date,
) {
  if (!Number.isInteger(count) || count < 1 || count > MAX_INSTALLMENTS) {
    throw new RangeError(`count must be between 1 and ${MAX_INSTALLMENTS}`);
  }
  const sum = toDecimal(total);
  const share = sum.div(count).toDecimalPlaces(2, Decimal.ROUND_DOWN);

  return Array.from({ length: count }, (_, index) => ({
    installmentOrder: index + 1,
    dueDate: addMonths(startDate, index),
    amount: (index === count - 1
      ? sum.minus(share.mul(count - 1))
      : share
    ).toFixed(2),
  }));
}

export function addMonths(date: Date, months: number) {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(
    Date.UTC(
      year,
      month,
      Math.min(date.getUTCDate(), lastDay),
      date.getUTCHours(),
      date.getUTCMinutes(),
      date.getUTCSeconds(),
      date.getUTCMilliseconds(),
    ),
  );
}

/** Calendar date in Jakarta (UTC+7) as UTC midnight. */
export const todayInJakarta = (now = new Date()) =>
  new Date(now.toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' }));
