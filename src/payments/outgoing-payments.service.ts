import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { extname } from 'path';
import { PrismaService } from '../common/services/prisma.service';
import { StorageService } from '../common/services/storage.service';
import {
  MAX_INSTALLMENTS,
  todayInJakarta,
} from '../invoices/installment-schedule';
import { PaymentApprovalsService } from './payment-approvals.service';
import {
  Actor,
  PAID_INSTALLMENT,
  isInstallmentPaid,
  paymentWords,
  recomputeOutgoingStatus,
  round2,
  sumDecimals,
  sumScheduledInstallments,
  toDecimal,
  userRefs,
} from './payment.util';
import {
  CreateOutgoingInstallmentDto,
  CreateOutgoingPaymentDto,
  DeleteOutgoingInstallmentDto,
  PayOutgoingInstallmentDto,
  UpdateOutgoingInstallmentDto,
  UpdateOutgoingPaymentDto,
} from './payments.validation';

export const DEFAULT_OUTGOING_CURRENCY = 'IDR';

const PAID_LOCKED =
  'Amount and currency cannot be changed after an installment is paid';

type InstallmentRow = {
  paymentDate: Date | null;
  dueDate: Date | null;
};

/** `isPaid`: the bank transaction happened. `isOverdue`: planned and past due (Jakarta date). */
export function installmentFlags(installment: InstallmentRow, today: Date) {
  const isPaid = isInstallmentPaid(installment);
  return {
    isPaid,
    isOverdue:
      !isPaid &&
      installment.dueDate !== null &&
      installment.dueDate !== undefined &&
      installment.dueDate.getTime() < today.getTime(),
  };
}

@Injectable()
export class OutgoingPaymentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly approvals: PaymentApprovalsService,
  ) {}

  async list(policyId: string) {
    const policy = await this.findPolicy(policyId);
    const invoices = await this.findPolicyInvoices(policyId);
    const latest = invoices[0] ?? null;

    const participants = await this.prisma.policyParticipant.findMany({
      where: { quotationId: policy.quotationId, deletedAt: null },
      include: {
        insuranceCompany: { select: { id: true, code: true, name: true } },
        outgoingPayments: {
          where: { deletedAt: null },
          include: {
            installments: {
              where: { deletedAt: null },
              orderBy: { installmentOrder: 'asc' },
              include: {
                approvalRequests: {
                  where: { status: 'PENDING' },
                  orderBy: { createdAt: 'desc' },
                  take: 1,
                  select: {
                    id: true,
                    action: true,
                    reason: true,
                    requestedById: true,
                    createdAt: true,
                  },
                },
              },
            },
          },
        },
      },
      orderBy: [{ orderNo: 'asc' }, { createdAt: 'asc' }],
    });

    // A policy can have one invoice per vessel. The suggestion adds up their
    // nett premiums, but only when they are all in the same currency.
    const sameCurrency =
      invoices.length > 0 &&
      invoices.every((invoice) => invoice.currency === invoices[0].currency);
    const withPremium = invoices.filter((i) => i.nettPremium != null);
    const nettPremium =
      sameCurrency && withPremium.length > 0
        ? sumDecimals(withPremium.map((i) => i.nettPremium))
        : null;

    const requesters = await userRefs(
      this.prisma,
      participants.flatMap((p) =>
        (p.outgoingPayments ?? []).flatMap((payment) =>
          payment.installments.map(
            (i) => i.approvalRequests?.[0]?.requestedById,
          ),
        ),
      ),
    );
    const today = todayInJakarta();

    return {
      policyId,
      // Latest invoice, kept for older clients. See `invoices` for all of them.
      invoice: latest && {
        id: latest.id,
        invoiceNumber: latest.invoiceNumber,
        currency: latest.currency,
        nettPremium: latest.nettPremium,
      },
      invoices,
      participants: participants.map(({ outgoingPayments, ...participant }) => {
        const payment = outgoingPayments[0] ?? null;
        const installments = payment?.installments ?? [];
        return {
          ...participant,
          // Only a suggestion: the amount owed to each underwriter is entered by hand.
          suggestedAmount:
            nettPremium !== null
              ? round2(toDecimal(participant.share).mul(nettPremium).div(100))
              : null,
          outgoingPayment: payment && {
            ...payment,
            amountInWords: paymentWords(payment.amount, payment.currency),
            installments: installments.map(
              ({ approvalRequests, ...installment }) => {
                const pending = approvalRequests?.[0] ?? null;
                return {
                  ...installment,
                  ...installmentFlags(installment, today),
                  amountInWords: paymentWords(
                    installment.amount,
                    payment.currency,
                  ),
                  pendingApproval: pending && {
                    ...pending,
                    requestedBy: requesters.get(pending.requestedById) ?? null,
                  },
                };
              },
            ),
            paid: sumDecimals(
              installments.filter(isInstallmentPaid).map((i) => i.amount),
            ),
            planned: sumDecimals(
              installments
                .filter((i) => !isInstallmentPaid(i))
                .map((i) => i.amount),
            ),
          },
        };
      }),
    };
  }

  async create(policyId: string, dto: CreateOutgoingPaymentDto, actor: Actor) {
    const policy = await this.findPolicy(policyId);
    const [invoice] = await this.findPolicyInvoices(policyId);

    return this.prisma.$transaction(async (tx) => {
      const participant = await tx.policyParticipant.findFirst({
        where: {
          id: dto.policyParticipantId,
          quotationId: policy.quotationId,
          deletedAt: null,
        },
        include: { insuranceCompany: { select: { name: true } } },
      });
      if (!participant) {
        throw new BadRequestException(
          'Participant does not belong to this policy',
        );
      }

      // Row lock on the participant so two requests cannot both create a payment.
      await tx.policyParticipant.updateMany({
        where: { id: participant.id },
        data: { updatedAt: new Date() },
      });

      const existing = await tx.outgoingPayment.findFirst({
        where: { policyParticipantId: participant.id, deletedAt: null },
        select: { id: true },
      });
      if (existing) {
        throw new ConflictException(
          'This participant already has an outgoing payment',
        );
      }

      const currency =
        dto.currency ?? invoice?.currency ?? DEFAULT_OUTGOING_CURRENCY;

      const payment = await tx.outgoingPayment.create({
        data: {
          policyParticipantId: participant.id,
          amount: dto.amount,
          currency,
          notes: dto.notes,
          status: 'WAITING_PAYMENT',
        },
      });

      await this.log(
        tx,
        'CREATE',
        payment.id,
        actor,
        `created outgoing payment of ${currency} ${toDecimal(dto.amount).toFixed(2)} to ${participant.insuranceCompany.name} for policy ${policy.policyNumber}`,
      );

      return payment;
    });
  }

  // Before money has left the bank everything may change; after the first paid
  // installment only the notes can.
  async update(id: string, dto: UpdateOutgoingPaymentDto, actor: Actor) {
    return this.prisma.$transaction(async (tx) => {
      await this.lockPayment(tx, id);
      const existing = await this.findPayment(id, tx);

      const changesAmount =
        dto.amount !== undefined &&
        (existing.amount === null ||
          !toDecimal(dto.amount).eq(toDecimal(existing.amount)));
      const changesCurrency =
        dto.currency !== undefined && dto.currency !== existing.currency;

      if (changesAmount || changesCurrency) {
        if (await this.hasPaidInstallment(tx, id)) {
          throw new BadRequestException(PAID_LOCKED);
        }
      }
      if (changesAmount) {
        const scheduled = await sumScheduledInstallments(tx as any, id);
        if (toDecimal(dto.amount).lt(scheduled)) {
          throw new BadRequestException(
            `Amount cannot be below the ${scheduled.toFixed(2)} already planned or paid in installments`,
          );
        }
      }

      const payment = await tx.outgoingPayment.update({
        where: { id },
        data: {
          ...(dto.amount !== undefined && { amount: dto.amount }),
          ...(dto.currency !== undefined && { currency: dto.currency }),
          ...(dto.notes !== undefined && { notes: dto.notes }),
        },
      });

      const result = await recomputeOutgoingStatus(tx as any, id);
      await this.log(
        tx,
        'UPDATE',
        id,
        actor,
        `updated outgoing payment of ${existing.policyParticipant.insuranceCompany.name}`,
      );

      return { ...payment, status: result?.status ?? payment.status };
    });
  }

  /** Cancels the payment while nothing has been paid yet. */
  async cancel(id: string, actor: Actor) {
    return this.prisma.$transaction(async (tx) => {
      await this.lockPayment(tx, id);
      const existing = await this.findPayment(id, tx);
      if (await this.hasPaidInstallment(tx, id)) {
        throw new BadRequestException(
          'An outgoing payment with a paid installment cannot be cancelled',
        );
      }

      const now = new Date();
      const { count: deletedInstallments } =
        await tx.outgoingInstallment.updateMany({
          where: { outgoingPaymentId: id, deletedAt: null, paymentDate: null },
          data: { deletedAt: now },
        });
      const { count } = await tx.outgoingPayment.updateMany({
        where: { id, deletedAt: null },
        data: { deletedAt: now },
      });
      if (count === 0) {
        throw new NotFoundException('Outgoing payment not found');
      }

      await this.log(
        tx,
        'DELETE',
        id,
        actor,
        `cancelled outgoing payment of ${existing.policyParticipant.insuranceCompany.name} with ${deletedInstallments} planned installment(s)`,
      );

      return { id, deletedInstallments };
    });
  }

  // With a payment date the installment is recorded as paid; without one it
  // is only planned for its due date.
  async addInstallment(
    id: string,
    dto: CreateOutgoingInstallmentDto,
    actor: Actor,
  ) {
    return this.prisma.$transaction(async (tx) => {
      await this.lockPayment(tx, id);
      const payment = await this.findPayment(id, tx);

      const active = await tx.outgoingInstallment.count({
        where: { outgoingPaymentId: id, deletedAt: null },
      });
      if (active >= MAX_INSTALLMENTS) {
        throw new BadRequestException(
          `An outgoing payment can have at most ${MAX_INSTALLMENTS} installments`,
        );
      }

      const scheduled = await sumScheduledInstallments(tx as any, id);
      const remaining = toDecimal(payment.amount).minus(scheduled);
      if (toDecimal(dto.amount).gt(remaining)) {
        throw new BadRequestException(
          `Installment exceeds the remaining amount of ${remaining.toFixed(2)}`,
        );
      }

      // Deleted installments are counted so an order number is never reused.
      const last = await tx.outgoingInstallment.findFirst({
        where: { outgoingPaymentId: id },
        orderBy: { installmentOrder: 'desc' },
        select: { installmentOrder: true },
      });

      const installment = await tx.outgoingInstallment.create({
        data: {
          outgoingPaymentId: id,
          installmentOrder: (last?.installmentOrder ?? 0) + 1,
          amount: dto.amount,
          dueDate: dto.dueDate,
          paymentDate: dto.paymentDate,
          notes: dto.notes,
        },
      });

      await recomputeOutgoingStatus(tx as any, id);
      await this.log(
        tx,
        'CREATE',
        id,
        actor,
        `${dto.paymentDate ? 'recorded' : 'planned'} installment ${installment.installmentOrder} of ${toDecimal(dto.amount).toFixed(2)} for outgoing payment of ${payment.policyParticipant.insuranceCompany.name}`,
      );

      return this.withFlags(installment);
    });
  }

  /** Changes a planned installment. A paid one is locked. */
  async updateInstallment(
    installmentId: string,
    dto: UpdateOutgoingInstallmentDto,
    actor: Actor,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const installment = await this.lockedInstallment(installmentId, tx);
      if (isInstallmentPaid(installment)) {
        throw new BadRequestException('A paid installment cannot be changed');
      }

      if (dto.amount !== undefined) {
        const payment = await this.findPayment(
          installment.outgoingPaymentId,
          tx,
        );
        const scheduled = await sumScheduledInstallments(
          tx as any,
          installment.outgoingPaymentId,
          installmentId,
        );
        const remaining = toDecimal(payment.amount).minus(scheduled);
        if (toDecimal(dto.amount).gt(remaining)) {
          throw new BadRequestException(
            `Installment exceeds the remaining amount of ${remaining.toFixed(2)}`,
          );
        }
      }

      const updated = await tx.outgoingInstallment.update({
        where: { id: installmentId },
        data: {
          ...(dto.amount !== undefined && { amount: dto.amount }),
          ...(dto.dueDate !== undefined && { dueDate: dto.dueDate }),
          ...(dto.notes !== undefined && { notes: dto.notes }),
        },
      });

      await this.log(
        tx,
        'UPDATE',
        installment.outgoingPaymentId,
        actor,
        `updated planned installment ${installment.installmentOrder}`,
      );

      return this.withFlags(updated);
    });
  }

  /** Records the bank transaction of a planned installment. */
  async payInstallment(
    installmentId: string,
    dto: PayOutgoingInstallmentDto,
    actor: Actor,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const installment = await this.lockedInstallment(installmentId, tx);

      const { count } = await tx.outgoingInstallment.updateMany({
        where: { id: installmentId, deletedAt: null, paymentDate: null },
        data: { paymentDate: dto.paymentDate },
      });
      if (count === 0) {
        throw new BadRequestException('Installment is already paid');
      }

      await recomputeOutgoingStatus(tx as any, installment.outgoingPaymentId);
      await this.log(
        tx,
        'UPDATE',
        installment.outgoingPaymentId,
        actor,
        `paid installment ${installment.installmentOrder} of ${toDecimal(installment.amount).toFixed(2)}`,
      );

      return this.withFlags({ ...installment, paymentDate: dto.paymentDate });
    });
  }

  async uploadInstallmentProof(
    installmentId: string,
    file: Express.Multer.File,
    actor: Actor,
  ) {
    const installment = await this.findInstallment(installmentId);

    const key = `payments/outgoing/${installmentId}/${randomUUID()}${extname(file.originalname)}`;
    const proofOfPaymentUrl = await this.storage.upload(
      key,
      file.buffer,
      file.mimetype,
    );

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.outgoingInstallment.update({
        where: { id: installmentId },
        data: { proofOfPaymentUrl },
      });
      await this.log(
        tx,
        'UPDATE',
        installment.outgoingPaymentId,
        actor,
        `uploaded proof ${file.originalname} for installment ${installment.installmentOrder}`,
      );
      return updated;
    });
  }

  /**
   * A planned installment is deleted at once. A paid one needs the head of
   * Finance: an approval request is opened instead and nothing changes yet.
   */
  async deleteInstallment(
    installmentId: string,
    dto: DeleteOutgoingInstallmentDto,
    actor: Actor,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const installment = await this.lockedInstallment(installmentId, tx);

      if (isInstallmentPaid(installment)) {
        const reason = dto?.reason;
        if (!reason) {
          throw new BadRequestException(
            'reason is required to delete a paid installment',
          );
        }
        const request = await this.approvals.createRequest(
          tx,
          {
            action: 'OUTGOING_INSTALLMENT_DELETE',
            outgoingInstallmentId: installmentId,
            reason,
          },
          actor,
        );
        await this.log(
          tx,
          'CREATE',
          installment.outgoingPaymentId,
          actor,
          `requested the deletion of paid installment ${installment.installmentOrder}: ${reason}`,
        );
        return {
          id: installmentId,
          deleted: false,
          approvalRequest: await this.approvals.get(request.id, tx),
        };
      }

      const { count } = await tx.outgoingInstallment.updateMany({
        where: { id: installmentId, deletedAt: null, paymentDate: null },
        data: { deletedAt: new Date() },
      });
      if (count === 0) {
        throw new NotFoundException('Outgoing installment not found');
      }

      await recomputeOutgoingStatus(tx as any, installment.outgoingPaymentId);
      await this.log(
        tx,
        'DELETE',
        installment.outgoingPaymentId,
        actor,
        `deleted planned installment ${installment.installmentOrder} of an outgoing payment`,
      );

      return { id: installmentId, deleted: true, approvalRequest: null };
    });
  }

  private withFlags<T extends InstallmentRow>(installment: T) {
    return {
      ...installment,
      ...installmentFlags(installment, todayInJakarta()),
    };
  }

  private async hasPaidInstallment(tx: any, outgoingPaymentId: string) {
    const paid = await tx.outgoingInstallment.count({
      where: { outgoingPaymentId, deletedAt: null, ...PAID_INSTALLMENT },
    });
    return paid > 0;
  }

  // Locks the parent payment (all installment writes of one payment are
  // serialised on it) and reads the installment again after the lock.
  private async lockedInstallment(installmentId: string, tx: any) {
    const found = await this.findInstallment(installmentId, tx);
    await this.lockPayment(tx, found.outgoingPaymentId);
    return this.findInstallment(installmentId, tx);
  }

  private lockPayment(tx: any, id: string) {
    return tx.outgoingPayment.updateMany({
      where: { id },
      data: { updatedAt: new Date() },
    });
  }

  private async findPolicy(policyId: string) {
    const policy = await this.prisma.policy.findFirst({
      where: { id: policyId, deletedAt: null },
      select: { id: true, quotationId: true, policyNumber: true },
    });
    if (!policy) throw new NotFoundException('Policy not found');
    return policy;
  }

  // Newest first, so the first one is the invoice older clients expect.
  private findPolicyInvoices(policyId: string) {
    return this.prisma.invoice.findMany({
      where: {
        deletedAt: null,
        requestInvoice: { policyId, deletedAt: null },
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        invoiceNumber: true,
        vesselName: true,
        currency: true,
        nettPremium: true,
      },
    });
  }

  private async findPayment(id: string, db: any = this.prisma) {
    const payment = await db.outgoingPayment.findFirst({
      where: { id, deletedAt: null },
      include: {
        policyParticipant: {
          include: { insuranceCompany: { select: { name: true } } },
        },
      },
    });
    if (!payment) throw new NotFoundException('Outgoing payment not found');
    return payment;
  }

  private async findInstallment(id: string, db: any = this.prisma) {
    const installment = await db.outgoingInstallment.findFirst({
      where: { id, deletedAt: null, outgoingPayment: { deletedAt: null } },
    });
    if (!installment) {
      throw new NotFoundException('Outgoing installment not found');
    }
    return installment;
  }

  private log(
    tx: any,
    action: string,
    referenceId: string,
    actor: Actor,
    description: string,
  ) {
    return tx.log.create({
      data: {
        action,
        referenceId,
        referenceType: 'OUTGOING_PAYMENT',
        userId: actor.id,
        description: `${actor.fullname} ${description}`,
      },
    });
  }
}
