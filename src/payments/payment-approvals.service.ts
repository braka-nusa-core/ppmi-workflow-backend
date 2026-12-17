import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../common/services/prisma.service';
import {
  Actor,
  isSuperadmin,
  lockInvoice,
  recomputeInvoiceStatus,
  recomputeOutgoingStatus,
  toDecimal,
  userRefs,
} from './payment.util';
import {
  ApproveRequestDto,
  ListPaymentApprovalsQuery,
  RejectRequestDto,
} from './payments.validation';

export type PaymentApprovalAction =
  | 'INCOMING_REFUND'
  | 'INCOMING_DELETE'
  | 'OUTGOING_INSTALLMENT_DELETE';

export type NewApprovalRequest =
  | {
      action: 'INCOMING_REFUND' | 'INCOMING_DELETE';
      incomingPaymentId: string;
      reason: string;
    }
  | {
      action: 'OUTGOING_INSTALLMENT_DELETE';
      outgoingInstallmentId: string;
      reason: string;
    };

const NOT_PENDING = 'Approval request is no longer pending';

const requestInclude = {
  incomingPayment: {
    select: {
      id: true,
      invoiceId: true,
      receiptNumber: true,
      amount: true,
      currency: true,
      status: true,
      deletedAt: true,
      invoice: { select: { invoiceNumber: true } },
    },
  },
  outgoingInstallment: {
    select: {
      id: true,
      outgoingPaymentId: true,
      installmentOrder: true,
      amount: true,
      dueDate: true,
      paymentDate: true,
      deletedAt: true,
      outgoingPayment: {
        select: {
          currency: true,
          policyParticipant: {
            select: {
              insuranceCompany: { select: { name: true } },
              quotation: {
                select: {
                  policy: { select: { id: true, policyNumber: true } },
                },
              },
            },
          },
        },
      },
    },
  },
} satisfies Prisma.PaymentApprovalRequestInclude;

type RequestRow = Prisma.PaymentApprovalRequestGetPayload<{
  include: typeof requestInclude;
}>;

@Injectable()
export class PaymentApprovalsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: ListPaymentApprovalsQuery) {
    const where: Prisma.PaymentApprovalRequestWhereInput = {
      ...(query.status && { status: query.status }),
      ...(query.action && { action: query.action }),
    };

    const [rows, total] = await Promise.all([
      this.prisma.paymentApprovalRequest.findMany({
        where,
        include: requestInclude,
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      this.prisma.paymentApprovalRequest.count({ where }),
    ]);

    const users = await userRefs(
      this.prisma,
      rows.flatMap((r) => [r.requestedById, r.decidedById]),
    );
    return {
      items: rows.map((row) => this.format(row, users)),
      total,
      page: query.page,
      limit: query.limit,
    };
  }

  async get(id: string, db: any = this.prisma) {
    const row = await this.findRequest(id, db);
    const users = await userRefs(db, [row.requestedById, row.decidedById]);
    return this.format(row, users);
  }

  /**
   * Opens a request for the head of Finance. Runs inside the caller's
   * transaction, after the caller has locked the target row. One target can
   * only have one PENDING request at a time.
   */
  async createRequest(tx: any, input: NewApprovalRequest, actor: Actor) {
    const target =
      input.action === 'OUTGOING_INSTALLMENT_DELETE'
        ? { outgoingInstallmentId: input.outgoingInstallmentId }
        : { incomingPaymentId: input.incomingPaymentId };

    const pending = await tx.paymentApprovalRequest.findFirst({
      where: { ...target, status: 'PENDING' },
      select: { id: true },
    });
    if (pending) {
      throw new ConflictException(
        'This payment already has a pending approval request',
      );
    }

    return tx.paymentApprovalRequest.create({
      data: {
        action: input.action,
        status: 'PENDING',
        reason: input.reason,
        requestedById: actor.id,
        ...target,
      },
    });
  }

  async approve(id: string, dto: ApproveRequestDto, actor: Actor) {
    return this.prisma.$transaction(async (tx) => {
      const request = await this.findPendingForDecision(id, actor, tx);

      // Status-guarded so two approvers cannot both act. If the target turns
      // out to be invalid below, the whole transaction (and this) rolls back.
      await this.closeRequest(tx, id, {
        status: 'APPROVED',
        decidedById: actor.id,
        decidedAt: new Date(),
        decisionNotes: dto?.notes ?? null,
      });
      await this.execute(tx, request, actor);
      await this.logDecision(tx, request, actor, 'APPROVE', 'approved');

      return this.get(id, tx);
    });
  }

  async reject(id: string, dto: RejectRequestDto, actor: Actor) {
    return this.prisma.$transaction(async (tx) => {
      const request = await this.findPendingForDecision(id, actor, tx);
      await this.closeRequest(tx, id, {
        status: 'REJECTED',
        decidedById: actor.id,
        decidedAt: new Date(),
        decisionNotes: dto.notes,
      });
      await this.logDecision(tx, request, actor, 'REJECT', 'rejected');
      return this.get(id, tx);
    });
  }

  async cancel(id: string, actor: Actor) {
    return this.prisma.$transaction(async (tx) => {
      const request = await this.findRequest(id, tx);
      if (request.status !== 'PENDING')
        throw new BadRequestException(NOT_PENDING);
      if (request.requestedById !== actor.id && !isSuperadmin(actor)) {
        throw new ForbiddenException(
          'Only the requester can cancel this request',
        );
      }
      await this.closeRequest(tx, id, {
        status: 'CANCELLED',
        decidedById: actor.id,
        decidedAt: new Date(),
      });
      await this.logDecision(tx, request, actor, 'CANCEL', 'cancelled');
      return this.get(id, tx);
    });
  }

  private async findPendingForDecision(id: string, actor: Actor, tx: any) {
    const request = await this.findRequest(id, tx);
    if (request.status !== 'PENDING')
      throw new BadRequestException(NOT_PENDING);
    if (request.requestedById === actor.id && !isSuperadmin(actor)) {
      throw new ForbiddenException('You cannot decide your own request');
    }
    return request;
  }

  private async closeRequest(
    tx: any,
    id: string,
    data: Prisma.PaymentApprovalRequestUpdateManyMutationInput,
  ) {
    const { count } = await tx.paymentApprovalRequest.updateMany({
      where: { id, status: 'PENDING' },
      data,
    });
    if (count === 0) throw new BadRequestException(NOT_PENDING);
  }

  // Carries out the approved action. Throws 400 when the target is no longer
  // valid, which rolls the approval back and leaves the request PENDING.
  private async execute(tx: any, request: RequestRow, actor: Actor) {
    const now = new Date();

    if (request.action === 'OUTGOING_INSTALLMENT_DELETE') {
      const installment = await tx.outgoingInstallment.findFirst({
        where: {
          id: request.outgoingInstallmentId,
          deletedAt: null,
          outgoingPayment: { deletedAt: null },
        },
        select: { id: true, outgoingPaymentId: true, installmentOrder: true },
      });
      if (!installment) {
        throw new BadRequestException('The installment no longer exists');
      }
      await tx.outgoingPayment.updateMany({
        where: { id: installment.outgoingPaymentId },
        data: { updatedAt: now },
      });
      const { count } = await tx.outgoingInstallment.updateMany({
        where: { id: installment.id, deletedAt: null },
        data: { deletedAt: now },
      });
      if (count === 0) {
        throw new BadRequestException('The installment no longer exists');
      }
      await recomputeOutgoingStatus(tx, installment.outgoingPaymentId);
      await this.log(
        tx,
        'DELETE',
        'OUTGOING_PAYMENT',
        installment.outgoingPaymentId,
        actor,
        `deleted paid installment ${installment.installmentOrder} of an outgoing payment (approval request ${request.id})`,
      );
      return;
    }

    const payment = await tx.incomingPayment.findFirst({
      where: { id: request.incomingPaymentId, deletedAt: null },
      select: { id: true, invoiceId: true, receiptNumber: true, status: true },
    });
    if (!payment) throw new BadRequestException('The payment no longer exists');
    await lockInvoice(tx, payment.invoiceId);

    if (request.action === 'INCOMING_REFUND') {
      const { count } = await tx.incomingPayment.updateMany({
        where: { id: payment.id, status: 'PAID', deletedAt: null },
        data: { status: 'REFUNDED' },
      });
      if (count === 0) {
        throw new BadRequestException('Only a PAID payment can be refunded');
      }
    } else {
      const { count } = await tx.incomingPayment.updateMany({
        where: { id: payment.id, deletedAt: null },
        data: { deletedAt: now },
      });
      if (count === 0) {
        throw new BadRequestException('The payment no longer exists');
      }
    }

    await recomputeInvoiceStatus(tx, payment.invoiceId);
    const refunded = request.action === 'INCOMING_REFUND';
    await this.log(
      tx,
      refunded ? 'UPDATE' : 'DELETE',
      'INCOMING_PAYMENT',
      payment.id,
      actor,
      `${refunded ? 'refunded' : 'deleted'} incoming payment ${payment.receiptNumber ?? payment.id} (approval request ${request.id})`,
    );
  }

  private async findRequest(id: string, db: any): Promise<RequestRow> {
    const request = await db.paymentApprovalRequest.findFirst({
      where: { id },
      include: requestInclude,
    });
    if (!request) {
      throw new NotFoundException('Payment approval request not found');
    }
    return request;
  }

  private format(
    row: RequestRow,
    users: Map<string, { id: string; fullname: string }>,
  ) {
    const { incomingPayment, outgoingInstallment, ...request } = row;
    const installmentPayment = outgoingInstallment?.outgoingPayment;
    const policy = installmentPayment?.policyParticipant.quotation.policy;

    return {
      ...request,
      requestedBy: users.get(row.requestedById) ?? null,
      decidedBy: (row.decidedById && users.get(row.decidedById)) || null,
      target: incomingPayment
        ? {
            type: 'INCOMING_PAYMENT' as const,
            incomingPaymentId: incomingPayment.id,
            invoiceId: incomingPayment.invoiceId,
            invoiceNumber: incomingPayment.invoice.invoiceNumber,
            receiptNumber: incomingPayment.receiptNumber,
            amount: incomingPayment.amount,
            currency: incomingPayment.currency,
            paymentStatus: incomingPayment.status,
            isDeleted: incomingPayment.deletedAt !== null,
          }
        : outgoingInstallment
          ? {
              type: 'OUTGOING_INSTALLMENT' as const,
              outgoingInstallmentId: outgoingInstallment.id,
              outgoingPaymentId: outgoingInstallment.outgoingPaymentId,
              installmentOrder: outgoingInstallment.installmentOrder,
              amount: outgoingInstallment.amount,
              currency: installmentPayment?.currency ?? null,
              dueDate: outgoingInstallment.dueDate,
              paymentDate: outgoingInstallment.paymentDate,
              insuranceCompanyName:
                installmentPayment?.policyParticipant.insuranceCompany.name ??
                null,
              policyId: policy?.id ?? null,
              policyNumber: policy?.policyNumber ?? null,
              isDeleted: outgoingInstallment.deletedAt !== null,
            }
          : null,
    };
  }

  private logDecision(
    tx: any,
    request: RequestRow,
    actor: Actor,
    action: 'APPROVE' | 'REJECT' | 'CANCEL',
    verb: string,
  ) {
    const what = {
      INCOMING_REFUND: 'refund',
      INCOMING_DELETE: 'deletion',
      OUTGOING_INSTALLMENT_DELETE: 'deletion',
    }[request.action];

    if (request.outgoingInstallment) {
      return this.log(
        tx,
        action,
        'OUTGOING_PAYMENT',
        request.outgoingInstallment.outgoingPaymentId,
        actor,
        `${verb} the ${what} request of installment ${request.outgoingInstallment.installmentOrder} (approval request ${request.id})`,
      );
    }
    const payment = request.incomingPayment;
    return this.log(
      tx,
      action,
      'INCOMING_PAYMENT',
      payment?.id ?? request.incomingPaymentId ?? request.id,
      actor,
      `${verb} the ${what} request of incoming payment ${payment?.receiptNumber ?? payment?.id} of ${payment?.currency ?? ''} ${toDecimal(payment?.amount).toFixed(2)} (approval request ${request.id})`,
    );
  }

  private log(
    tx: any,
    action: string,
    referenceType: 'INCOMING_PAYMENT' | 'OUTGOING_PAYMENT',
    referenceId: string,
    actor: Actor,
    description: string,
  ) {
    return tx.log.create({
      data: {
        action,
        referenceId,
        referenceType,
        userId: actor.id,
        description: `${actor.fullname} ${description}`,
      },
    });
  }
}
