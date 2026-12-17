import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { MAX_INSTALLMENTS } from './installment-schedule';

export const INVOICE_CURRENCIES = ['IDR', 'USD'] as const;
export const INVOICE_STATUSES = [
  'UNPAID',
  'PARTIALLY_PAID',
  'PAID',
  'INVOICE_ISSUED',
] as const;
export const INVOICE_DOCUMENT_TYPES = ['INVOICE_PDF', 'VOUCHER'] as const;

// Amounts arrive as number or string and stay strings, so no float is involved.
const decimalInput = (maxDecimals: number) =>
  z
    .union([z.string(), z.number()])
    .transform((value) => String(value).trim())
    .refine((value) => /^\d+(\.\d+)?$/.test(value), {
      message: 'Must be a non-negative number',
    })
    .refine((value) => (value.split('.')[1] ?? '').length <= maxDecimals, {
      message: `Must have at most ${maxDecimals} decimal places`,
    });

const money = decimalInput(2);
const rate = decimalInput(4);
const text = z.string().trim().min(1).nullable().optional();

export const invoiceItemSchema = z.object({
  description: z.string().trim().min(1),
  policyNumber: text,
  voyageFrom: text,
  voyageTo: text,
  subjectInterest: text,
  sailingStart: z.coerce.date().nullable().optional(),
  sailingEnd: z.coerce.date().nullable().optional(),
  sumInsured: money.nullable().optional(),
  rate: rate.nullable().optional(),
  // Optional override. The server recomputes it when it is absent.
  total: money.nullable().optional(),
});

const invoiceFields = {
  invoiceNumber: z.string().trim().min(1).optional(),
  issueDate: z.coerce.date(),
  dueDate: z.coerce.date().optional(),
  paymentTermDays: z.number().int().min(0).max(365).default(14),
  currency: z.enum(INVOICE_CURRENCIES),
  insuranceTypeLabel: text,
  billToName: z.string().trim().min(1),
  billToAddress: text,
  coverName: text,
  items: z.array(invoiceItemSchema).min(1),
  discount: money.optional(),
  stampDutyPolicyCost: money.optional(),
  bankId: z.string().min(1).nullable().optional(),
  paymentDetail: text,
  notes: text,
  signerName: text,
  signerTitle: text,
  // One invoice covers one vessel. With vesselId the printed name is copied
  // from the vessel master; vesselName is only kept when there is no vesselId.
  // null is accepted (as sent back by the draft) and means "no vessel".
  vesselId: z.string().trim().min(1).nullable().optional(),
  vesselName: text,
};

export const createInvoiceSchema = z.object(invoiceFields);

// Every field optional; sent items replace all existing items.
export const updateInvoiceSchema = z.object({
  ...invoiceFields,
  invoiceNumber: invoiceFields.invoiceNumber,
  issueDate: invoiceFields.issueDate.optional(),
  paymentTermDays: z.number().int().min(0).max(365).optional(),
  currency: invoiceFields.currency.optional(),
  billToName: invoiceFields.billToName.optional(),
  items: invoiceFields.items.optional(),
});

export const listInvoicesQuerySchema = z.object({
  status: z.enum(INVOICE_STATUSES).optional(),
  currency: z.enum(INVOICE_CURRENCIES).optional(),
  q: z.string().trim().min(1).optional(),
  requestInvoiceId: z.string().min(1).optional(),
  vesselId: z.string().min(1).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const invoiceDraftQuerySchema = z.object({
  vesselId: z.string().trim().min(1).optional(),
});

const positiveMoney = money.refine((value) => /[1-9]/.test(value), {
  message: 'Must be greater than 0',
});

export const installmentInputSchema = z.object({
  dueDate: z.coerce.date(),
  amount: positiveMoney,
  notes: text,
});

export const replaceInstallmentsSchema = z.object({
  installments: z
    .array(installmentInputSchema)
    .min(1)
    .max(MAX_INSTALLMENTS)
    .superRefine((installments, ctx) => {
      installments.forEach((installment, index) => {
        const previous = installments[index - 1];
        if (
          previous &&
          installment.dueDate.getTime() < previous.dueDate.getTime()
        ) {
          ctx.addIssue({
            code: 'custom',
            path: [index, 'dueDate'],
            message: 'Due dates must not go back in time',
          });
        }
      });
    }),
});

export const generateInstallmentsSchema = z.object({
  count: z.number().int().min(1).max(MAX_INSTALLMENTS),
  // Defaults to the policy period start, else the invoice issue date.
  startDate: z.coerce.date().optional(),
});

export const upsertInvoiceNumberSettingSchema = z.object({
  suffix: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9]{1,10}$/, 'Suffix must be 1-10 characters of A-Z or 0-9'),
});

// Multipart field, so it is always a string.
export const createInvoiceDocumentSchema = z.object({
  documentType: z.enum(INVOICE_DOCUMENT_TYPES),
});

export class CreateInvoiceDto extends createZodDto(createInvoiceSchema) {}
export class UpdateInvoiceDto extends createZodDto(updateInvoiceSchema) {}
export class UpsertInvoiceNumberSettingDto extends createZodDto(
  upsertInvoiceNumberSettingSchema,
) {}
export class CreateInvoiceDocumentDto extends createZodDto(
  createInvoiceDocumentSchema,
) {}
export class ReplaceInstallmentsDto extends createZodDto(
  replaceInstallmentsSchema,
) {}
export class GenerateInstallmentsDto extends createZodDto(
  generateInstallmentsSchema,
) {}
export type ListInvoicesQuery = z.infer<typeof listInvoicesQuerySchema>;
export type InvoiceDraftQuery = z.infer<typeof invoiceDraftQuerySchema>;
export type InvoiceItemInput = z.infer<typeof invoiceItemSchema>;
