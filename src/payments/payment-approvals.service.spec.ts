import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../common/services/prisma.service';
import { Prisma } from '../generated/prisma/client';
import { PaymentApprovalsService } from './payment-approvals.service';
import {
  approvalReasonSchema,
  listPaymentApprovalsQuerySchema,
  rejectRequestSchema,
} from './payments.validation';

const D = (v: string | number) => new Prisma.Decimal(v);

describe('PaymentApprovalsService', () => {
  let service: PaymentApprovalsService;

  const prismaMock = {
    paymentApprovalRequest: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
      updateMany: vi.fn(),
    },
    incomingPayment: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      updateMany: vi.fn(),
    },
    invoice: { findFirst: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    outgoingPayment: {
      findFirst: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    outgoingInstallment: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      updateMany: vi.fn(),
    },
    user: { findMany: vi.fn() },
    log: { create: vi.fn() },
    $transaction: vi.fn(),
  };

  const requester = {
    id: 'user-1',
    fullname: 'Finance User',
    role: 'USER' as const,
  };
  const head = {
    id: 'head-1',
    fullname: 'Head Finance',
    role: 'USER' as const,
  };
  const superadmin = {
    id: 'user-1',
    fullname: 'Admin',
    role: 'SUPERADMIN' as const,
  };

  const incomingRequest = (overrides: Record<string, unknown> = {}) => ({
    id: 'req-1',
    action: 'INCOMING_REFUND',
    status: 'PENDING',
    incomingPaymentId: 'pay-1',
    outgoingInstallmentId: null,
    reason: 'Client paid twice',
    requestedById: 'user-1',
    decidedById: null,
    decidedAt: null,
    decisionNotes: null,
    incomingPayment: {
      id: 'pay-1',
      invoiceId: 'inv-1',
      receiptNumber: '001/HM-PPMI/X/2026',
      amount: D('100'),
      currency: 'USD',
      status: 'PAID',
      deletedAt: null,
      invoice: { invoiceNumber: 'INV-1' },
    },
    outgoingInstallment: null,
    ...overrides,
  });

  const installmentRequest = () => ({
    ...incomingRequest(),
    action: 'OUTGOING_INSTALLMENT_DELETE',
    incomingPaymentId: null,
    outgoingInstallmentId: 'ins-1',
    incomingPayment: null,
    outgoingInstallment: {
      id: 'ins-1',
      outgoingPaymentId: 'out-1',
      installmentOrder: 2,
      amount: D('250'),
      dueDate: null,
      paymentDate: new Date('2026-12-01'),
      deletedAt: null,
      outgoingPayment: {
        currency: 'IDR',
        policyParticipant: {
          insuranceCompany: { name: 'Insurer A' },
          quotation: { policy: { id: 'pol-1', policyNumber: 'P-1' } },
        },
      },
    },
  });

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      providers: [
        PaymentApprovalsService,
        { provide: PrismaService, useValue: prismaMock },
      ],
    }).compile();
    service = module.get(PaymentApprovalsService);

    vi.resetAllMocks();
    prismaMock.$transaction.mockImplementation(async (cb) => cb(prismaMock));
    prismaMock.paymentApprovalRequest.findFirst.mockResolvedValue(
      incomingRequest(),
    );
    prismaMock.paymentApprovalRequest.updateMany.mockResolvedValue({
      count: 1,
    });
    prismaMock.incomingPayment.findFirst.mockResolvedValue({
      id: 'pay-1',
      invoiceId: 'inv-1',
      receiptNumber: '001/HM-PPMI/X/2026',
      status: 'PAID',
    });
    prismaMock.incomingPayment.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.incomingPayment.findMany.mockResolvedValue([]);
    prismaMock.invoice.findFirst.mockResolvedValue({
      id: 'inv-1',
      balanceDue: D('1000'),
    });
    prismaMock.user.findMany.mockResolvedValue([
      { id: 'user-1', fullname: 'Finance User' },
      { id: 'head-1', fullname: 'Head Finance' },
    ]);
  });

  describe('validation', () => {
    it('requires a reason for a request and notes for a rejection', () => {
      expect(approvalReasonSchema.safeParse({}).success).toBe(false);
      expect(approvalReasonSchema.safeParse({ reason: '  ' }).success).toBe(
        false,
      );
      expect(rejectRequestSchema.safeParse({}).success).toBe(false);
    });

    it('parses list filters with paging defaults', () => {
      expect(listPaymentApprovalsQuerySchema.parse({})).toEqual({
        page: 1,
        limit: 50,
      });
      expect(
        listPaymentApprovalsQuerySchema.safeParse({ status: 'DONE' }).success,
      ).toBe(false);
    });
  });

  describe('list and get', () => {
    it('filters, pages and summarises the target', async () => {
      prismaMock.paymentApprovalRequest.findMany.mockResolvedValue([
        incomingRequest(),
        installmentRequest(),
      ]);
      prismaMock.paymentApprovalRequest.count.mockResolvedValue(12);

      const result = await service.list(
        listPaymentApprovalsQuerySchema.parse({
          status: 'PENDING',
          page: '2',
          limit: '10',
        }),
      );

      expect(prismaMock.paymentApprovalRequest.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { status: 'PENDING' },
          orderBy: { createdAt: 'desc' },
          skip: 10,
          take: 10,
        }),
      );
      expect(result.total).toBe(12);
      expect(result.items[0]).not.toHaveProperty('incomingPayment');
      expect(result.items[0].requestedBy).toEqual({
        id: 'user-1',
        fullname: 'Finance User',
      });
      expect(result.items[0].target).toEqual({
        type: 'INCOMING_PAYMENT',
        incomingPaymentId: 'pay-1',
        invoiceId: 'inv-1',
        invoiceNumber: 'INV-1',
        receiptNumber: '001/HM-PPMI/X/2026',
        amount: D('100'),
        currency: 'USD',
        paymentStatus: 'PAID',
        isDeleted: false,
      });
      expect(result.items[1].target).toEqual({
        type: 'OUTGOING_INSTALLMENT',
        outgoingInstallmentId: 'ins-1',
        outgoingPaymentId: 'out-1',
        installmentOrder: 2,
        amount: D('250'),
        currency: 'IDR',
        dueDate: null,
        paymentDate: new Date('2026-12-01'),
        insuranceCompanyName: 'Insurer A',
        policyId: 'pol-1',
        policyNumber: 'P-1',
        isDeleted: false,
      });
    });

    it('returns 404 for an unknown request', async () => {
      prismaMock.paymentApprovalRequest.findFirst.mockResolvedValue(null);
      await expect(service.get('x')).rejects.toThrow(NotFoundException);
    });
  });

  describe('approve', () => {
    it('refunds the payment and recomputes the invoice in one transaction', async () => {
      await service.approve('req-1', { notes: 'ok' }, head);

      expect(prismaMock.paymentApprovalRequest.updateMany).toHaveBeenCalledWith(
        {
          where: { id: 'req-1', status: 'PENDING' },
          data: {
            status: 'APPROVED',
            decidedById: 'head-1',
            decidedAt: expect.any(Date),
            decisionNotes: 'ok',
          },
        },
      );
      expect(prismaMock.incomingPayment.updateMany).toHaveBeenCalledWith({
        where: { id: 'pay-1', status: 'PAID', deletedAt: null },
        data: { status: 'REFUNDED' },
      });
      // Invoice row locked, then the status follows the remaining PAID payments.
      expect(prismaMock.invoice.updateMany).toHaveBeenCalled();
      expect(prismaMock.invoice.update).toHaveBeenCalledWith({
        where: { id: 'inv-1' },
        data: { status: 'UNPAID' },
      });
      const actions = prismaMock.log.create.mock.calls.map(
        (c) => c[0].data.action,
      );
      expect(actions).toEqual(['UPDATE', 'APPROVE']);
    });

    it('soft deletes the payment for a delete request', async () => {
      prismaMock.paymentApprovalRequest.findFirst.mockResolvedValue(
        incomingRequest({ action: 'INCOMING_DELETE' }),
      );
      prismaMock.incomingPayment.findMany.mockResolvedValue([
        { amount: D('400') },
      ]);

      await service.approve('req-1', undefined, head);

      expect(prismaMock.incomingPayment.updateMany).toHaveBeenCalledWith({
        where: { id: 'pay-1', deletedAt: null },
        data: { deletedAt: expect.any(Date) },
      });
      expect(prismaMock.invoice.update).toHaveBeenCalledWith({
        where: { id: 'inv-1' },
        data: { status: 'PARTIALLY_PAID' },
      });
    });

    it('soft deletes a paid installment and recomputes the outgoing status', async () => {
      prismaMock.paymentApprovalRequest.findFirst.mockResolvedValue(
        installmentRequest(),
      );
      prismaMock.outgoingInstallment.findFirst.mockResolvedValue({
        id: 'ins-1',
        outgoingPaymentId: 'out-1',
        installmentOrder: 2,
      });
      prismaMock.outgoingInstallment.updateMany.mockResolvedValue({ count: 1 });
      prismaMock.outgoingPayment.findFirst.mockResolvedValue({
        id: 'out-1',
        amount: D('500'),
      });
      prismaMock.outgoingInstallment.findMany.mockResolvedValue([]);

      await service.approve('req-1', {}, head);

      expect(prismaMock.outgoingInstallment.updateMany).toHaveBeenCalledWith({
        where: { id: 'ins-1', deletedAt: null },
        data: { deletedAt: expect.any(Date) },
      });
      expect(prismaMock.outgoingPayment.update).toHaveBeenCalledWith({
        where: { id: 'out-1' },
        data: { status: 'WAITING_PAYMENT' },
      });
      expect(prismaMock.log.create.mock.calls[0][0].data).toEqual(
        expect.objectContaining({
          action: 'DELETE',
          referenceType: 'OUTGOING_PAYMENT',
          referenceId: 'out-1',
        }),
      );
    });

    it('fails with 400 when the payment is no longer PAID (transaction rolls back)', async () => {
      prismaMock.incomingPayment.updateMany.mockResolvedValue({ count: 0 });
      await expect(service.approve('req-1', {}, head)).rejects.toThrow(
        'Only a PAID payment can be refunded',
      );
      expect(prismaMock.invoice.update).not.toHaveBeenCalled();
    });

    it('fails with 400 when the payment was deleted meanwhile', async () => {
      prismaMock.incomingPayment.findFirst.mockResolvedValue(null);
      await expect(service.approve('req-1', {}, head)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('fails with 400 when the installment was deleted meanwhile', async () => {
      prismaMock.paymentApprovalRequest.findFirst.mockResolvedValue(
        installmentRequest(),
      );
      prismaMock.outgoingInstallment.findFirst.mockResolvedValue(null);
      await expect(service.approve('req-1', {}, head)).rejects.toThrow(
        'The installment no longer exists',
      );
    });

    it('does not let the requester decide, unless SUPERADMIN', async () => {
      await expect(service.approve('req-1', {}, requester)).rejects.toThrow(
        ForbiddenException,
      );
      await expect(
        service.reject('req-1', { notes: 'no' }, requester),
      ).rejects.toThrow(ForbiddenException);
      expect(
        prismaMock.paymentApprovalRequest.updateMany,
      ).not.toHaveBeenCalled();

      await service.approve('req-1', {}, superadmin);
      expect(prismaMock.incomingPayment.updateMany).toHaveBeenCalled();
    });

    it('refuses a request that is no longer pending', async () => {
      prismaMock.paymentApprovalRequest.findFirst.mockResolvedValue(
        incomingRequest({ status: 'REJECTED' }),
      );
      await expect(service.approve('req-1', {}, head)).rejects.toThrow(
        'no longer pending',
      );

      // Or loses the race to another decision.
      prismaMock.paymentApprovalRequest.findFirst.mockResolvedValue(
        incomingRequest(),
      );
      prismaMock.paymentApprovalRequest.updateMany.mockResolvedValue({
        count: 0,
      });
      await expect(service.approve('req-1', {}, head)).rejects.toThrow(
        'no longer pending',
      );
      expect(prismaMock.incomingPayment.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('reject and cancel', () => {
    it('rejects with notes and leaves the payment alone', async () => {
      await service.reject('req-1', { notes: 'Refund not agreed' }, head);

      expect(prismaMock.paymentApprovalRequest.updateMany).toHaveBeenCalledWith(
        {
          where: { id: 'req-1', status: 'PENDING' },
          data: {
            status: 'REJECTED',
            decidedById: 'head-1',
            decidedAt: expect.any(Date),
            decisionNotes: 'Refund not agreed',
          },
        },
      );
      expect(prismaMock.incomingPayment.updateMany).not.toHaveBeenCalled();
      expect(prismaMock.log.create.mock.calls[0][0].data.action).toBe('REJECT');
    });

    it('lets only the requester (or SUPERADMIN) cancel', async () => {
      await expect(service.cancel('req-1', head)).rejects.toThrow(
        'Only the requester can cancel',
      );

      await service.cancel('req-1', requester);
      expect(
        prismaMock.paymentApprovalRequest.updateMany.mock.calls[0][0].data
          .status,
      ).toBe('CANCELLED');
      expect(prismaMock.log.create.mock.calls[0][0].data.action).toBe('CANCEL');

      await expect(
        service.cancel('req-1', { ...head, role: 'SUPERADMIN' }),
      ).resolves.toBeDefined();
    });

    it('cannot cancel a decided request', async () => {
      prismaMock.paymentApprovalRequest.findFirst.mockResolvedValue(
        incomingRequest({ status: 'APPROVED' }),
      );
      await expect(service.cancel('req-1', requester)).rejects.toThrow(
        'no longer pending',
      );
    });
  });
});
