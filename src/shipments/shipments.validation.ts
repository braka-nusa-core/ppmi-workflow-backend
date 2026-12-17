import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import {
  SHIPMENT_DOCUMENT_TYPES,
  SHIPMENT_STATUSES,
} from './shipments.constants';

// Multipart form fields arrive as strings, so empty strings mean "not sent".
const emptyToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

// Accepts "cn_dn", "cn-dn", "CN/DN" or "cover note" and stores the enum value.
const normaliseDocumentType = (value: unknown) => {
  const present = emptyToUndefined(value);
  return typeof present === 'string'
    ? present
        .trim()
        .toUpperCase()
        .replace(/[\s/-]+/g, '_')
    : present;
};

const text = z.string().trim().min(1);

const invoiceIds = z
  .array(z.string().trim().min(1))
  .min(1)
  .refine((ids) => new Set(ids).size === ids.length, {
    message: 'invoiceIds must not contain duplicates',
  });

const shipmentFields = {
  courier: text.optional(),
  trackingNumber: text.optional(),
  shipmentDate: z.coerce.date().optional(),
  receiver: text.optional(),
  receiverAddress: text.optional(),
  notes: text.optional(),
};

/** Body of POST /invoices/:invoiceId/shipments (one invoice from the path). */
export const createShipmentSchema = z.object(shipmentFields);

/** Body of POST /shipments (one or more invoices). */
export const createShipmentWithInvoicesSchema = z.object({
  invoiceIds,
  ...shipmentFields,
});

export const shipmentInvoicesSchema = z.object({ invoiceIds });

export const updateShipmentSchema = z.object({
  courier: text.nullable().optional(),
  trackingNumber: text.nullable().optional(),
  shipmentDate: z.coerce.date().nullable().optional(),
  receiver: text.nullable().optional(),
  receiverAddress: text.nullable().optional(),
  notes: text.nullable().optional(),
});

export const deliverShipmentSchema = z.object({
  receivedDate: z.coerce.date(),
  receiver: text.optional(),
});

export const createShipmentDocumentSchema = z.object({
  documentType: z.preprocess(
    normaliseDocumentType,
    z.enum(SHIPMENT_DOCUMENT_TYPES),
  ),
});

export const listShipmentsQuerySchema = z.object({
  status: z.enum(SHIPMENT_STATUSES).optional(),
  invoiceId: z.string().min(1).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export class CreateShipmentDto extends createZodDto(createShipmentSchema) {}
export class CreateShipmentWithInvoicesDto extends createZodDto(
  createShipmentWithInvoicesSchema,
) {}
export class ShipmentInvoicesDto extends createZodDto(shipmentInvoicesSchema) {}
export class UpdateShipmentDto extends createZodDto(updateShipmentSchema) {}
export class DeliverShipmentDto extends createZodDto(deliverShipmentSchema) {}
export class CreateShipmentDocumentDto extends createZodDto(
  createShipmentDocumentSchema,
) {}
export type ListShipmentsQuery = z.infer<typeof listShipmentsQuerySchema>;
