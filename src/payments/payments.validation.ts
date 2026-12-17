import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { Prisma } from '../generated/prisma/client';

const MAX_AMOUNT = new Prisma.Decimal('9999999999999.99');

// Accepts a number or a numeric string and returns an exact Decimal.
export const moneySchema = z
  .union([z.number(), z.string().trim()])
  .refine(
    (value) => {
      try {
        const d = new Prisma.Decimal(value);
        return (
          d.isFinite() && d.gt(0) && d.lte(MAX_AMOUNT) && d.decimalPlaces() <= 2
        );
      } catch {
        return false;
      }
    },
    { message: 'amount must be greater than 0 with at most 2 decimals' },
  )
  .transform((value) => new Prisma.Decimal(value));

const text = z.string().trim().min(1);
const currencySchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z]{3}$/, 'currency must be a 3 letter code')
  .transform((value) => value.toUpperCase());

export const createIncomingPaymentSchema = z.object({
  paymentDate: z.coerce.date(),
  amount: moneySchema,
  paymentMethod: text.optional(),
  bankId: z.string().min(1).optional(),
  receiptNumber: text.optional(),
  notes: text.optional(),
});

export const updateIncomingPaymentSchema = z.object({
  paymentDate: z.coerce.date().optional(),
  amount: moneySchema.optional(),
  paymentMethod: text.nullable().optional(),
  bankId: z.string().min(1).nullable().optional(),
  receiptNumber: text.nullable().optional(),
  notes: text.nullable().optional(),
});

export const createOutgoingPaymentSchema = z.object({
  policyParticipantId: z.string().min(1),
  amount: moneySchema,
  currency: currencySchema.optional(),
  notes: text.optional(),
});

export const updateOutgoingPaymentSchema = z.object({
  amount: moneySchema.optional(),
  currency: currencySchema.optional(),
  notes: text.nullable().optional(),
});

export const createOutgoingInstallmentSchema = z
  .object({
    amount: moneySchema,
    // Without a payment date the installment is only planned.
    dueDate: z.coerce.date().optional(),
    paymentDate: z.coerce.date().optional(),
    notes: text.optional(),
  })
  .refine((value) => value.dueDate || value.paymentDate, {
    message: 'dueDate or paymentDate is required',
    path: ['dueDate'],
  });

export const updateOutgoingInstallmentSchema = z.object({
  amount: moneySchema.optional(),
  dueDate: z.coerce.date().optional(),
  notes: text.nullable().optional(),
});

export const payOutgoingInstallmentSchema = z.object({
  paymentDate: z.coerce.date(),
});

export const verifyIncomingPaymentSchema = z
  .object({
    status: z.enum(['VERIFIED', 'REJECTED']),
    notes: text.optional(),
  })
  .refine((value) => value.status !== 'REJECTED' || value.notes, {
    message: 'notes is required when rejecting',
    path: ['notes'],
  });

// Refunds and deletions of recorded payments wait for the head of Finance.
export const approvalReasonSchema = z.object({
  reason: text.max(2000),
});

// A planned installment is deleted at once and needs no reason.
export const deleteOutgoingInstallmentSchema = z
  .object({ reason: text.max(2000).optional() })
  .optional();

export const approveRequestSchema = z
  .object({ notes: text.max(2000).optional() })
  .optional();

export const rejectRequestSchema = z.object({
  notes: text.max(2000),
});

export const PAYMENT_APPROVAL_ACTIONS = [
  'INCOMING_REFUND',
  'INCOMING_DELETE',
  'OUTGOING_INSTALLMENT_DELETE',
] as const;
export const APPROVAL_REQUEST_STATUSES = [
  'PENDING',
  'APPROVED',
  'REJECTED',
  'CANCELLED',
] as const;

export const listPaymentApprovalsQuerySchema = z.object({
  status: z.enum(APPROVAL_REQUEST_STATUSES).optional(),
  action: z.enum(PAYMENT_APPROVAL_ACTIONS).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export type ListPaymentApprovalsQuery = z.infer<
  typeof listPaymentApprovalsQuerySchema
>;

export class CreateIncomingPaymentDto extends createZodDto(
  createIncomingPaymentSchema,
) {}
export class UpdateIncomingPaymentDto extends createZodDto(
  updateIncomingPaymentSchema,
) {}
export class CreateOutgoingPaymentDto extends createZodDto(
  createOutgoingPaymentSchema,
) {}
export class UpdateOutgoingPaymentDto extends createZodDto(
  updateOutgoingPaymentSchema,
) {}
export class CreateOutgoingInstallmentDto extends createZodDto(
  createOutgoingInstallmentSchema,
) {}
export class UpdateOutgoingInstallmentDto extends createZodDto(
  updateOutgoingInstallmentSchema,
) {}
export class PayOutgoingInstallmentDto extends createZodDto(
  payOutgoingInstallmentSchema,
) {}
export class VerifyIncomingPaymentDto extends createZodDto(
  verifyIncomingPaymentSchema,
) {}
export class ApprovalReasonDto extends createZodDto(approvalReasonSchema) {}
export class RejectRequestDto extends createZodDto(rejectRequestSchema) {}
export type DeleteOutgoingInstallmentDto = z.infer<
  typeof deleteOutgoingInstallmentSchema
>;
export type ApproveRequestDto = z.infer<typeof approveRequestSchema>;
