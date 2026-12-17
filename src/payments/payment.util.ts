import { Prisma } from '../generated/prisma/client';
import { amountInWords } from '../common/utils/amount-in-words';

type Decimal = Prisma.Decimal;
const Decimal = Prisma.Decimal;

export type Actor = {
  id: string;
  fullname: string;
  role?: 'SUPERADMIN' | 'USER';
};

export const isSuperadmin = (actor: Actor) => actor.role === 'SUPERADMIN';

// Minimal slice of the transaction client these helpers need, so they can be
// unit tested without a real database.
type Tx = {
  invoice: {
    findFirst: (args: any) => Promise<any>;
    update: (args: any) => Promise<any>;
    updateMany: (args: any) => Promise<any>;
  };
  incomingPayment: { findMany: (args: any) => Promise<any[]> };
  outgoingPayment: {
    findFirst: (args: any) => Promise<any>;
    update: (args: any) => Promise<any>;
  };
  outgoingInstallment: { findMany: (args: any) => Promise<any[]> };
};

export const ZERO = new Decimal(0);

export function toDecimal(value: Decimal | string | number | null | undefined) {
  return value === null || value === undefined ? ZERO : new Decimal(value);
}

export function sumDecimals(
  values: Array<Decimal | string | number | null | undefined>,
) {
  return values.reduce<Decimal>((total, v) => total.plus(toDecimal(v)), ZERO);
}

export function round2(value: Decimal) {
  return value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

export type InvoicePaymentStatus = 'UNPAID' | 'PARTIALLY_PAID' | 'PAID';

export function computeInvoiceStatus(
  paid: Decimal,
  balanceDue: Decimal | string | number | null | undefined,
): InvoicePaymentStatus {
  if (paid.lte(0)) return 'UNPAID';
  // Without a total the invoice can never be proven fully paid.
  if (balanceDue === null || balanceDue === undefined) return 'PARTIALLY_PAID';
  return paid.lt(toDecimal(balanceDue)) ? 'PARTIALLY_PAID' : 'PAID';
}

export type OutgoingStatus =
  | 'WAITING_PAYMENT'
  | 'PARTIAL_PAYMENT'
  | 'FULLY_PAID';

export function computeOutgoingStatus(
  paid: Decimal,
  amount: Decimal | string | number | null | undefined,
): OutgoingStatus {
  if (paid.lte(0)) return 'WAITING_PAYMENT';
  return paid.lt(toDecimal(amount)) ? 'PARTIAL_PAYMENT' : 'FULLY_PAID';
}

// Takes a row lock on the invoice so two concurrent payments cannot both pass
// the balance check. Must run inside the transaction that writes the payment.
export async function lockInvoice(tx: Tx, invoiceId: string) {
  await tx.invoice.updateMany({
    where: { id: invoiceId },
    data: { updatedAt: new Date() },
  });
}

export async function sumPaidIncoming(
  tx: Tx,
  invoiceId: string,
  excludePaymentId?: string,
) {
  const payments = await tx.incomingPayment.findMany({
    where: {
      invoiceId,
      deletedAt: null,
      status: 'PAID',
      ...(excludePaymentId && { id: { not: excludePaymentId } }),
    },
    select: { amount: true },
  });
  return sumDecimals(payments.map((p) => p.amount));
}

// Recomputes the invoice status from the non-deleted PAID incoming payments.
// Call after every incoming payment write, inside the same transaction.
export async function recomputeInvoiceStatus(tx: Tx, invoiceId: string) {
  const invoice = await tx.invoice.findFirst({
    where: { id: invoiceId },
    select: { id: true, balanceDue: true },
  });
  if (!invoice) return null;

  const paid = await sumPaidIncoming(tx, invoiceId);
  const status = computeInvoiceStatus(paid, invoice.balanceDue);
  await tx.invoice.update({ where: { id: invoiceId }, data: { status } });
  return { paid, status };
}

// Installments only count as paid once the money has left the bank, i.e. once
// `paymentDate` is set. Without it an installment is only planned.
export const PAID_INSTALLMENT = { paymentDate: { not: null } } as const;
export const PLANNED_INSTALLMENT = { paymentDate: null } as const;

export const isInstallmentPaid = (installment: { paymentDate?: Date | null }) =>
  installment.paymentDate !== null && installment.paymentDate !== undefined;

async function sumOutgoingInstallments(
  tx: Tx,
  outgoingPaymentId: string,
  filter: object,
  excludeInstallmentId?: string,
) {
  const installments = await tx.outgoingInstallment.findMany({
    where: {
      outgoingPaymentId,
      deletedAt: null,
      ...filter,
      ...(excludeInstallmentId && { id: { not: excludeInstallmentId } }),
    },
    select: { amount: true },
  });
  return sumDecimals(installments.map((i) => i.amount));
}

/** Sum of the PAID (non-deleted) installments of an outgoing payment. */
export function sumInstallments(
  tx: Tx,
  outgoingPaymentId: string,
  excludeInstallmentId?: string,
) {
  return sumOutgoingInstallments(
    tx,
    outgoingPaymentId,
    PAID_INSTALLMENT,
    excludeInstallmentId,
  );
}

/**
 * Sum of all non-deleted installments, planned and paid. Together they may not
 * exceed the amount of the outgoing payment.
 */
export function sumScheduledInstallments(
  tx: Tx,
  outgoingPaymentId: string,
  excludeInstallmentId?: string,
) {
  return sumOutgoingInstallments(
    tx,
    outgoingPaymentId,
    {},
    excludeInstallmentId,
  );
}

// Recomputes the outgoing payment status from its PAID installments. Planned
// installments do not count. Call after every outgoing payment or installment
// write, in the same transaction.
export async function recomputeOutgoingStatus(
  tx: Tx,
  outgoingPaymentId: string,
) {
  const payment = await tx.outgoingPayment.findFirst({
    where: { id: outgoingPaymentId },
    select: { id: true, amount: true },
  });
  if (!payment) return null;

  const paid = await sumInstallments(tx, outgoingPaymentId);
  const status = computeOutgoingStatus(paid, payment.amount);
  await tx.outgoingPayment.update({
    where: { id: outgoingPaymentId },
    data: { status },
  });
  return { paid, status };
}

const ROMAN_MONTHS = [
  'I',
  'II',
  'III',
  'IV',
  'V',
  'VI',
  'VII',
  'VIII',
  'IX',
  'X',
  'XI',
  'XII',
];

/** Month of the date (UTC) in Roman numerals, e.g. October is `X`. */
export const romanMonth = (date: Date) => ROMAN_MONTHS[date.getUTCMonth()];

/**
 * The part of a receipt number after the sequence:
 * `/{TYPECODE}-PPMI/{ROMAN_MONTH}/{YYYY}`, e.g. `/HM-PPMI/X/2026`.
 * Uses the UTC date, like invoice numbers use the issue date.
 */
export function receiptNumberSuffix(typeCode: string, paymentDate: Date) {
  return `/${typeCode.trim().toUpperCase()}-PPMI/${romanMonth(paymentDate)}/${paymentDate.getUTCFullYear()}`;
}

/**
 * Next receipt number given the numbers already used with the same suffix.
 * The sequence restarts every month per insurance type: `048/HM-PPMI/X/2026`.
 */
export function nextReceiptNumber(
  suffix: string,
  usedNumbers: Array<string | null | undefined>,
) {
  let highest = 0;
  for (const number of usedNumbers) {
    if (!number || !number.endsWith(suffix)) continue;
    const sequence = number.slice(0, -suffix.length);
    if (/^\d+$/.test(sequence)) {
      highest = Math.max(highest, parseInt(sequence, 10));
    }
  }
  return `${String(highest + 1).padStart(3, '0')}${suffix}`;
}

/**
 * Amount in words for payment documents, matching the invoice wording.
 * Null when the amount is missing or the currency is not IDR or USD.
 */
export function paymentWords(
  amount: Decimal | string | number | null | undefined,
  currency: string | null | undefined,
) {
  if (amount === null || amount === undefined) return null;
  if (currency !== 'IDR' && currency !== 'USD') return null;
  return amountInWords(amount.toString(), currency);
}

export type UserRef = { id: string; fullname: string };

/** Names of the given users by id, deleted users included. */
export async function userRefs(
  db: { user: { findMany: (args: any) => Promise<any[]> } },
  ids: Array<string | null | undefined>,
) {
  const unique = [...new Set(ids.filter((id): id is string => !!id))];
  if (unique.length === 0) return new Map<string, UserRef>();
  const users: UserRef[] = await db.user.findMany({
    where: { id: { in: unique } },
    select: { id: true, fullname: true },
  });
  return new Map(users.map((user) => [user.id, user]));
}
