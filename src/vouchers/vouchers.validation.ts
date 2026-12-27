import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const VOUCHER_TYPES = [
  'PREMIUM_INSURED',
  'PREMIUM_INSURANCE',
  'GENERAL',
  'OPERATIONAL',
  'PETTY_CASH',
] as const;
export const VOUCHER_STATUSES = [
  'DRAFT',
  'WAITING_APPROVAL',
  'APPROVED',
  'REJECTED',
] as const;
export const VOUCHER_CURRENCIES = ['IDR', 'USD'] as const;

// Matches Voucher.amount Decimal(18, 2): at most 16 digits before the point.
const MAX_INTEGER_DIGITS = 16;

// Amounts arrive as number or string and stay strings, so no float is involved.
export const voucherAmount = z
  .union([z.string(), z.number()])
  .transform((value) => String(value).trim())
  .refine((value) => /^\d+(\.\d+)?$/.test(value), {
    message: 'Must be a positive number',
  })
  .refine((value) => (value.split('.')[1] ?? '').length <= 2, {
    message: 'Must have at most 2 decimal places',
  })
  .refine(
    (value) =>
      value.split('.')[0].replace(/^0+/, '').length <= MAX_INTEGER_DIGITS,
    { message: 'Amount is too large' },
  )
  .refine((value) => /[1-9]/.test(value), {
    message: 'Must be greater than 0',
  });

const text = z.string().trim().min(1);
const optionalText = text.nullable().optional();
const reference = z.string().trim().min(1).nullable().optional();

const voucherFields = {
  // Typed by Finance when the official number is already known; generated otherwise.
  voucherNumber: text.max(50).optional(),
  type: z.enum(VOUCHER_TYPES),
  // Defaults to today (Asia/Jakarta) when omitted.
  voucherDate: z.coerce.date().optional(),
  // Only GENERAL vouchers may have a due date.
  dueDate: z.coerce.date().nullable().optional(),
  currency: z.enum(VOUCHER_CURRENCIES).optional(),
  amount: voucherAmount.optional(),
  description: optionalText,
  payee: optionalText,
  bankId: reference,
  invoiceId: reference,
  incomingPaymentId: reference,
  outgoingPaymentId: reference,
  outgoingInstallmentId: reference,
  signedByName: optionalText,
  acknowledgedByName: optionalText,
};

export const createVoucherSchema = z.object(voucherFields);

export const updateVoucherSchema = z.object({
  ...voucherFields,
  type: voucherFields.type.optional(),
});

export const rejectVoucherSchema = z.object({
  notes: text,
});

export const markVoucherPaidSchema = z.object({
  paidAt: z.coerce.date(),
});

export const listVouchersQuerySchema = z.object({
  type: z.enum(VOUCHER_TYPES).optional(),
  status: z.enum(VOUCHER_STATUSES).optional(),
  currency: z.enum(VOUCHER_CURRENCIES).optional(),
  q: z.string().trim().min(1).optional(),
  voucherDateFrom: z.coerce.date().optional(),
  voucherDateTo: z.coerce.date().optional(),
  dueDateFrom: z.coerce.date().optional(),
  dueDateTo: z.coerce.date().optional(),
  invoiceId: z.string().min(1).optional(),
  outgoingPaymentId: z.string().min(1).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export class CreateVoucherDto extends createZodDto(createVoucherSchema) {}
export class UpdateVoucherDto extends createZodDto(updateVoucherSchema) {}
export class RejectVoucherDto extends createZodDto(rejectVoucherSchema) {}
export class MarkVoucherPaidDto extends createZodDto(markVoucherPaidSchema) {}
export type ListVouchersQuery = z.infer<typeof listVouchersQuerySchema>;
