import { z } from 'zod';
import { DUE_KINDS } from './due-payments.query';
import { daysBetween } from './finance-dates';

/** Longest range a payment report may cover, counting both ends. */
export const MAX_REPORT_DAYS = 366;

export const DUE_STATUSES = ['UPCOMING', 'OVERDUE', 'ALL'] as const;
export const REPORT_GROUPS = ['week', 'month'] as const;

// A calendar date in Asia/Jakarta, kept as UTC midnight of that date.
const calendarDate = z.iso
  .date({ message: 'Must be a date in YYYY-MM-DD format' })
  .transform((value) => new Date(`${value}T00:00:00.000Z`));

const currency = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{3}$/, 'currency must be a 3 letter code');

const fromNotAfterTo = (value: { from?: Date; to?: Date }) =>
  !value.from || !value.to || value.from.getTime() <= value.to.getTime();
const fromNotAfterToIssue = {
  message: 'from must not be after to',
  path: ['from'],
};

export const duePaymentsQuerySchema = z
  .object({
    from: calendarDate.optional(),
    to: calendarDate.optional(),
    status: z.enum(DUE_STATUSES).default('ALL'),
    kind: z.enum(DUE_KINDS).optional(),
    currency: currency.optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  })
  .refine(fromNotAfterTo, fromNotAfterToIssue);

export const paymentReportQuerySchema = z
  .object({
    from: calendarDate,
    to: calendarDate,
    groupBy: z.enum(REPORT_GROUPS).default('week'),
  })
  .refine(fromNotAfterTo, fromNotAfterToIssue)
  .refine((value) => daysBetween(value.from, value.to) + 1 <= MAX_REPORT_DAYS, {
    message: `The range may cover at most ${MAX_REPORT_DAYS} days`,
    path: ['to'],
  });

export type DuePaymentsQuery = z.infer<typeof duePaymentsQuerySchema>;
export type PaymentReportQuery = z.infer<typeof paymentReportQuerySchema>;
