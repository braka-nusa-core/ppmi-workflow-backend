import { INestApplication, Type } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuthGuard } from '../guards/auth.guard';
import { PermissionGuard } from '../guards/permission.guard';
import { InvoiceDocumentsController } from '../../invoices/invoice-documents.controller';
import { InvoiceDocumentsService } from '../../invoices/invoice-documents.service';
import { IncomingPaymentsController } from '../../payments/incoming-payments.controller';
import { IncomingPaymentsService } from '../../payments/incoming-payments.service';
import { OutgoingPaymentsController } from '../../payments/outgoing-payments.controller';
import { OutgoingPaymentsService } from '../../payments/outgoing-payments.service';
import { PoliciesController } from '../../policies/policies.controller';
import { PoliciesService } from '../../policies/policies.service';
import { QuotationAttachmentsController } from '../../quotations/quotation-attachments.controller';
import { QuotationAttachmentsService } from '../../quotations/quotation-attachments.service';
import { RequestInvoicesController } from '../../request-invoices/request-invoices.controller';
import { RequestInvoicesService } from '../../request-invoices/request-invoices.service';
import { ShipmentsController } from '../../shipments/shipments.controller';
import { ShipmentsService } from '../../shipments/shipments.service';
import { VesselDocumentsController } from '../../vessels/vessel-documents.controller';
import { VesselDocumentsService } from '../../vessels/vessel-documents.service';
import { VesselRequirementsService } from '../../vessels/vessel-requirements.service';
import { VoucherDocumentsController } from '../../vouchers/voucher-documents.controller';
import { VoucherDocumentsService } from '../../vouchers/voucher-documents.service';

/**
 * Sends real multipart uploads through every upload route, with the guards and
 * services mocked, to prove each route uses the content check: a real PDF or
 * image reaches the service, a file with a faked type is rejected with 400.
 */

const TINY_PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
  'latin1',
);
const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48,
  0x44, 0x52,
]);
const JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);
const TEXT = Buffer.from('just some text, not a real file');
const EXE = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);

type Route = {
  name: string;
  controller: Type<unknown>;
  services: Type<unknown>[];
  serviceMethod: string;
  path: string;
  fields?: Record<string, string>;
};

const ROUTES: Route[] = [
  {
    name: 'request-invoices.controller (RFI document)',
    controller: RequestInvoicesController,
    services: [RequestInvoicesService],
    serviceMethod: 'addDocument',
    path: '/request-invoices/rfi1/documents',
    fields: { documentType: 'POLICY_DOCUMENT' },
  },
  {
    name: 'policies.controller (policy document)',
    controller: PoliciesController,
    services: [PoliciesService],
    serviceMethod: 'uploadDocument',
    path: '/policies/pol1/document',
  },
  {
    name: 'policies.controller (issue policy with file)',
    controller: PoliciesController,
    services: [PoliciesService],
    serviceMethod: 'issue',
    path: '/quotations/q1/issue-policy',
    fields: { policyNumber: 'POL-001' },
  },
  {
    name: 'quotation-attachments.controller',
    controller: QuotationAttachmentsController,
    services: [QuotationAttachmentsService],
    serviceMethod: 'create',
    path: '/quotations/q1/attachments',
  },
  {
    name: 'invoice-documents.controller',
    controller: InvoiceDocumentsController,
    services: [InvoiceDocumentsService],
    serviceMethod: 'create',
    path: '/invoices/inv1/documents',
    fields: { documentType: 'INVOICE_PDF' },
  },
  {
    name: 'shipments.controller (shipment document)',
    controller: ShipmentsController,
    services: [ShipmentsService],
    serviceMethod: 'addDocument',
    path: '/shipments/shp1/documents',
    fields: { documentType: 'RFI' },
  },
  {
    name: 'vessel-documents.controller',
    controller: VesselDocumentsController,
    services: [VesselDocumentsService, VesselRequirementsService],
    serviceMethod: 'create',
    path: '/vessels/v1/documents',
    fields: { category: 'CERTIFICATE' },
  },
  {
    name: 'incoming-payments.controller (payment proof)',
    controller: IncomingPaymentsController,
    services: [IncomingPaymentsService],
    serviceMethod: 'uploadProof',
    path: '/incoming-payments/pay1/proof',
  },
  {
    name: 'outgoing-payments.controller (installment proof)',
    controller: OutgoingPaymentsController,
    services: [OutgoingPaymentsService],
    serviceMethod: 'uploadInstallmentProof',
    path: '/outgoing-installments/ins1/proof',
  },
  {
    name: 'voucher-documents.controller (voucher attachment)',
    controller: VoucherDocumentsController,
    services: [VoucherDocumentsService],
    serviceMethod: 'create',
    path: '/vouchers/v1/documents',
  },
];

const allowAll = {
  canActivate: (context: {
    switchToHttp: () => { getRequest: () => Record<string, unknown> };
  }) => {
    context.switchToHttp().getRequest().credentials = {
      sub: 'user1',
      fullname: 'Tester',
      role: 'USER',
    };
    return true;
  },
};

describe.each(ROUTES)('upload route: $name', (route) => {
  let app: INestApplication;
  const mocks = new Map<
    Type<unknown>,
    Record<string, ReturnType<typeof vi.fn>>
  >();

  beforeAll(async () => {
    const providers = route.services.map((service) => {
      const methods: Record<string, ReturnType<typeof vi.fn>> = {};
      mocks.set(service, methods);
      // Only the method names of the real service, so Nest does not mistake
      // the mock for a promise or a lifecycle hook.
      const names = Object.getOwnPropertyNames(service.prototype).filter(
        (name) => name !== 'constructor',
      );
      for (const name of names) {
        methods[name] = vi.fn().mockResolvedValue({ _id: 'ok' });
      }
      const mock = methods;
      return { provide: service, useValue: mock };
    });

    const moduleRef = await Test.createTestingModule({
      controllers: [route.controller],
      providers,
    })
      .overrideGuard(AuthGuard)
      .useValue(allowAll)
      .overrideGuard(PermissionGuard)
      .useValue(allowAll)
      .compile();

    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  const serviceMethod = () =>
    mocks.get(route.services[0])![route.serviceMethod];

  const upload = (buffer: Buffer, filename: string, contentType: string) => {
    let req = request(app.getHttpServer()).post(route.path);
    for (const [key, value] of Object.entries(route.fields ?? {})) {
      req = req.field(key, value);
    }
    return req.attach('file', buffer, { filename, contentType });
  };

  it.each([
    ['a one page PDF', TINY_PDF, 'scan.pdf', 'application/pdf'],
    ['a PNG image', PNG, 'photo.png', 'image/png'],
    ['a JPEG image', JPEG, 'photo.jpg', 'image/jpeg'],
  ])('accepts %s', async (_label, buffer, filename, contentType) => {
    serviceMethod()?.mockClear();
    const res = await upload(buffer, filename, contentType);

    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    expect(serviceMethod()).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['text sent as a PDF', TEXT, 'fake.pdf', 'application/pdf'],
    ['an executable sent as a PNG', EXE, 'fake.png', 'image/png'],
    ['a PNG sent as a PDF', PNG, 'fake.pdf', 'application/pdf'],
  ])('rejects %s', async (_label, buffer, filename, contentType) => {
    serviceMethod()?.mockClear();
    const res = await upload(buffer, filename, contentType);

    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('Validation failed');
    expect(serviceMethod() ?? vi.fn()).not.toHaveBeenCalled();
  });
});
