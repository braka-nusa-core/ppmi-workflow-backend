import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { extname } from 'path';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../common/services/prisma.service';
import { StorageService } from '../common/services/storage.service';
import { PaymentApprovalsService } from './payment-approvals.service';
import {
  Actor,
  isSuperadmin,
  lockInvoice,
  nextReceiptNumber,
  paymentWords,
  receiptNumberSuffix,
  recomputeInvoiceStatus,
  sumPaidIncoming,
  toDecimal,
  userRefs,
} from './payment.util';
import {
  ApprovalReasonDto,
  CreateIncomingPaymentDto,
  UpdateIncomingPaymentDto,
  VerifyIncomingPaymentDto,
} from './payments.validation';

type InvoiceRow = {
  id: string;
  invoiceNumber: string;
  status: string;
  balanceDue: Prisma.Decimal | null;
  currency: string;
  requestInvoice?: {
    policy?: { insuranceType?: { code: string } | null } | null;
  } | null;
};

export const RECEIPT_NUMBER_TAKEN = 'Receipt number is already used';
const MAX_RECEIPT_ATTEMPTS = 3;
// Only used when an invoice somehow has no insurance type to take the code from.
const FALLBACK_TYPE_CODE = 'PPMI';

const isUniqueViolation = (error: unknown) =>
  (error as { code?: string } | null)?.code === 'P2002';

// A rejected payment goes back to the head of Finance once it is corrected.
const RESET_VERIFICATION = {
  verificationStatus: 'PENDING',
  verifiedById: null,
  verifiedAt: null,
  verificationNotes: null,
} as const;

const paymentInclude = {
  bank: { select: { id: true, name: true } },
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
} as const;

@Injectable()
export class IncomingPaymentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly approvals: PaymentApprovalsService,
  ) {}

  async list(invoiceId: string) {
    const invoice = await this.findInvoice(invoiceId);

    const payments = await this.prisma.incomingPayment.findMany({
      where: { invoiceId, deletedAt: null },
      include: paymentInclude,
      orderBy: [{ paymentDate: 'asc' }, { createdAt: 'asc' }],
    });

    const paid = await sumPaidIncoming(this.prisma as any, invoiceId);
    const balanceDue = toDecimal(invoice.balanceDue);

    return {
      summary: {
        balanceDue,
        paid,
        remaining: balanceDue.minus(paid),
        status: invoice.status,
      },
      payments: await this.formatPayments(payments, invoice.currency),
    };
  }

  async get(id: string, db: any = this.prisma) {
    const payment = await db.incomingPayment.findFirst({
      where: { id, deletedAt: null },
      include: {
        ...paymentInclude,
        invoice: {
          select: {
            id: true,
            invoiceNumber: true,
            currency: true,
            status: true,
          },
        },
      },
    });
    if (!payment) throw new NotFoundException('Incoming payment not found');
    const [formatted] = await this.formatPayments(
      [payment],
      payment.invoice?.currency,
      db,
    );
    return formatted;
  }

  // A number typed by Finance is used as is and refused when taken. A
  // generated number can lose a race with another payment recorded at the same
  // moment; then the next number is generated and tried again.
  async create(invoiceId: string, dto: CreateIncomingPaymentDto, actor: Actor) {
    if (dto.receiptNumber) {
      await this.assertReceiptNumberFree(dto.receiptNumber);
      return this.record(invoiceId, dto, actor);
    }

    for (let attempt = 1; ; attempt++) {
      try {
        return await this.record(invoiceId, dto, actor);
      } catch (error) {
        const raced =
          error instanceof BadRequestException &&
          error.message === RECEIPT_NUMBER_TAKEN;
        if (!raced || attempt >= MAX_RECEIPT_ATTEMPTS) throw error;
      }
    }
  }

  private record(
    invoiceId: string,
    dto: CreateIncomingPaymentDto,
    actor: Actor,
  ) {
    return this.mapReceiptConflict(() =>
      this.prisma.$transaction(async (tx) => {
        const invoice = await this.findInvoice(invoiceId, tx);
        if (invoice.status === 'PAID') {
          throw new BadRequestException('Invoice is already fully paid');
        }
        await this.assertBank(dto.bankId, tx);

        await lockInvoice(tx as any, invoiceId);
        await this.assertWithinBalance(tx, invoice, dto.amount);

        const receiptNumber =
          dto.receiptNumber ??
          (await this.generateReceiptNumber(
            tx,
            invoice.requestInvoice?.policy?.insuranceType?.code ??
              FALLBACK_TYPE_CODE,
            dto.paymentDate,
          ));

        const payment = await tx.incomingPayment.create({
          data: {
            invoiceId,
            paymentDate: dto.paymentDate,
            amount: dto.amount,
            paymentMethod: dto.paymentMethod,
            bankId: dto.bankId,
            receiptNumber,
            notes: dto.notes,
            currency: invoice.currency,
            status: 'PAID',
            recordedById: actor.id,
          },
        });

        await recomputeInvoiceStatus(tx as any, invoiceId);
        await this.log(
          tx,
          'CREATE',
          payment.id,
          actor,
          `recorded incoming payment ${receiptNumber} of ${invoice.currency} ${toDecimal(dto.amount).toFixed(2)} for invoice ${invoice.invoiceNumber}`,
        );

        return payment;
      }),
    );
  }

  async uploadProof(id: string, file: Express.Multer.File, actor: Actor) {
    const payment = await this.findPayment(id);

    const key = `payments/incoming/${id}/${randomUUID()}${extname(file.originalname)}`;
    const proofOfPaymentUrl = await this.storage.upload(
      key,
      file.buffer,
      file.mimetype,
    );

    return this.prisma.$transaction(async (tx) => {
      await this.lockPayment(tx, id);
      const current = await this.findPayment(id, tx);
      const updated = await tx.incomingPayment.update({
        where: { id },
        data: {
          proofOfPaymentUrl,
          ...(current.verificationStatus === 'REJECTED' && RESET_VERIFICATION),
        },
      });
      await this.log(
        tx,
        'UPDATE',
        id,
        actor,
        `uploaded proof of payment ${file.originalname} for incoming payment ${payment.receiptNumber ?? id}`,
      );
      return updated;
    });
  }

  async update(id: string, dto: UpdateIncomingPaymentDto, actor: Actor) {
    if (dto.receiptNumber) {
      await this.assertReceiptNumberFree(dto.receiptNumber, id);
    }

    return this.mapReceiptConflict(() =>
      this.prisma.$transaction(async (tx) => {
        await this.lockPayment(tx, id);
        const existing = await this.findPayment(id, tx);

        if (
          existing.verificationStatus === 'VERIFIED' &&
          this.changesVerifiedFields(existing, dto)
        ) {
          throw new BadRequestException(
            'A verified payment cannot change its amount, payment date, bank or receipt number',
          );
        }
        await this.assertBank(dto.bankId, tx);

        if (dto.amount !== undefined) {
          if (existing.status !== 'PAID') {
            throw new BadRequestException(
              'Amount of a refunded payment cannot be changed',
            );
          }
          await lockInvoice(tx as any, existing.invoiceId);
          const invoice = await this.findInvoice(existing.invoiceId, tx);
          await this.assertWithinBalance(tx, invoice, dto.amount, id);
        }

        const payment = await tx.incomingPayment.update({
          where: { id },
          data: {
            ...(dto.paymentDate !== undefined && {
              paymentDate: dto.paymentDate,
            }),
            ...(dto.amount !== undefined && { amount: dto.amount }),
            ...(dto.paymentMethod !== undefined && {
              paymentMethod: dto.paymentMethod,
            }),
            ...(dto.bankId !== undefined && { bankId: dto.bankId }),
            ...(dto.receiptNumber !== undefined && {
              receiptNumber: dto.receiptNumber,
            }),
            ...(dto.notes !== undefined && { notes: dto.notes }),
            ...(existing.verificationStatus === 'REJECTED' &&
              RESET_VERIFICATION),
          },
        });

        await recomputeInvoiceStatus(tx as any, existing.invoiceId);
        await this.log(
          tx,
          'UPDATE',
          id,
          actor,
          `updated incoming payment ${payment.receiptNumber ?? id}`,
        );

        return payment;
      }),
    );
  }

  /**
   * Verification by the head of Finance, for reconciliation with insurers and
   * clubs. It does not change the invoice status, which keeps following the
   * PAID payments.
   */
  async verify(id: string, dto: VerifyIncomingPaymentDto, actor: Actor) {
    return this.prisma.$transaction(async (tx) => {
      const payment = await this.findPayment(id, tx);
      if (payment.recordedById === actor.id && !isSuperadmin(actor)) {
        throw new ForbiddenException(
          'You cannot verify a payment you recorded',
        );
      }

      const { count } = await tx.incomingPayment.updateMany({
        where: { id, deletedAt: null, verificationStatus: 'PENDING' },
        data: {
          verificationStatus: dto.status,
          verifiedById: actor.id,
          verifiedAt: new Date(),
          verificationNotes: dto.notes ?? null,
        },
      });
      if (count === 0) {
        throw new BadRequestException(
          'Payment is not waiting for verification',
        );
      }

      const verified = dto.status === 'VERIFIED';
      await this.log(
        tx,
        verified ? 'APPROVE' : 'REJECT',
        id,
        actor,
        `${verified ? 'verified' : 'rejected'} incoming payment ${payment.receiptNumber ?? id}${dto.notes ? `: ${dto.notes}` : ''}`,
      );

      return this.get(id, tx);
    });
  }

  /** Asks the head of Finance to refund the payment. Nothing changes yet. */
  async refund(id: string, dto: ApprovalReasonDto, actor: Actor) {
    return this.requestApproval(id, 'INCOMING_REFUND', dto.reason, actor);
  }

  /** Asks the head of Finance to delete the payment. Nothing changes yet. */
  async delete(id: string, dto: ApprovalReasonDto, actor: Actor) {
    return this.requestApproval(id, 'INCOMING_DELETE', dto.reason, actor);
  }

  private requestApproval(
    id: string,
    action: 'INCOMING_REFUND' | 'INCOMING_DELETE',
    reason: string,
    actor: Actor,
  ) {
    return this.prisma.$transaction(async (tx) => {
      // Row lock, so two requests for the same payment cannot both pass the
      // "one pending request" check.
      await this.lockPayment(tx, id);
      const payment = await this.findPayment(id, tx);
      if (action === 'INCOMING_REFUND' && payment.status !== 'PAID') {
        throw new BadRequestException('Only a PAID payment can be refunded');
      }

      const request = await this.approvals.createRequest(
        tx,
        { action, incomingPaymentId: id, reason },
        actor,
      );
      await this.log(
        tx,
        'CREATE',
        id,
        actor,
        `requested ${action === 'INCOMING_REFUND' ? 'a refund' : 'the deletion'} of incoming payment ${payment.receiptNumber ?? id}: ${reason}`,
      );

      return this.approvals.get(request.id, tx);
    });
  }

  private changesVerifiedFields(
    existing: {
      amount: Prisma.Decimal | null;
      paymentDate: Date | null;
      bankId: string | null;
      receiptNumber: string | null;
    },
    dto: UpdateIncomingPaymentDto,
  ) {
    return (
      (dto.amount !== undefined &&
        (existing.amount === null ||
          !toDecimal(dto.amount).eq(toDecimal(existing.amount)))) ||
      (dto.paymentDate !== undefined &&
        dto.paymentDate.getTime() !== existing.paymentDate?.getTime()) ||
      (dto.bankId !== undefined && dto.bankId !== existing.bankId) ||
      (dto.receiptNumber !== undefined &&
        dto.receiptNumber !== existing.receiptNumber)
    );
  }

  private async formatPayments(
    payments: any[],
    invoiceCurrency: string | null | undefined,
    db: any = this.prisma,
  ) {
    const users = await userRefs(
      db,
      payments.flatMap((p) => [
        p.verifiedById,
        p.approvalRequests?.[0]?.requestedById,
      ]),
    );

    return payments.map(({ approvalRequests, ...payment }) => {
      const pending = approvalRequests?.[0] ?? null;
      return {
        ...payment,
        amountInWords: paymentWords(
          payment.amount,
          payment.currency ?? invoiceCurrency,
        ),
        verifiedBy:
          (payment.verifiedById && users.get(payment.verifiedById)) || null,
        pendingApproval: pending && {
          ...pending,
          requestedBy: users.get(pending.requestedById) ?? null,
        },
      };
    });
  }

  private async assertWithinBalance(
    tx: any,
    invoice: InvoiceRow,
    amount: Prisma.Decimal,
    excludePaymentId?: string,
  ) {
    if (invoice.balanceDue === null || invoice.balanceDue === undefined) {
      throw new BadRequestException('Invoice has no balance due');
    }
    const paid = await sumPaidIncoming(tx, invoice.id, excludePaymentId);
    const remaining = toDecimal(invoice.balanceDue).minus(paid);
    if (toDecimal(amount).gt(remaining)) {
      throw new BadRequestException(
        `Amount exceeds the remaining balance of ${remaining.toFixed(2)}`,
      );
    }
  }

  private async assertBank(bankId: string | null | undefined, tx: any) {
    if (!bankId) return;
    const bank = await tx.bank.findFirst({
      where: { id: bankId, deletedAt: null },
      select: { id: true },
    });
    if (!bank) throw new BadRequestException('Bank not found');
  }

  // Soft-deleted payments are included: the unique index covers them too.
  private async assertReceiptNumberFree(
    receiptNumber: string,
    excludePaymentId?: string,
  ) {
    const taken = await this.prisma.incomingPayment.findFirst({
      where: {
        receiptNumber,
        ...(excludePaymentId && { id: { not: excludePaymentId } }),
      },
      select: { id: true },
    });
    if (taken) throw new BadRequestException(RECEIPT_NUMBER_TAKEN);
  }

  private async mapReceiptConflict<T>(run: () => Promise<T>) {
    try {
      return await run();
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new BadRequestException(RECEIPT_NUMBER_TAKEN);
      }
      throw error;
    }
  }

  /**
   * Official Finance format `NNN/{TYPECODE}-PPMI/{ROMAN_MONTH}/{YYYY}`, e.g.
   * `048/HM-PPMI/X/2026`, from the payment date. The sequence restarts every
   * month per insurance type. Soft-deleted payments count too, so a number is
   * never reused.
   */
  private async generateReceiptNumber(
    tx: any,
    typeCode: string,
    paymentDate: Date,
  ) {
    const suffix = receiptNumberSuffix(typeCode, paymentDate);
    const used = await tx.incomingPayment.findMany({
      where: { receiptNumber: { endsWith: suffix } },
      select: { receiptNumber: true },
    });
    return nextReceiptNumber(
      suffix,
      used.map((p: { receiptNumber: string | null }) => p.receiptNumber),
    );
  }

  private lockPayment(tx: any, id: string) {
    return tx.incomingPayment.updateMany({
      where: { id },
      data: { updatedAt: new Date() },
    });
  }

  private async findInvoice(
    invoiceId: string,
    db: any = this.prisma,
  ): Promise<InvoiceRow> {
    const invoice = await db.invoice.findFirst({
      where: { id: invoiceId, deletedAt: null },
      select: {
        id: true,
        invoiceNumber: true,
        status: true,
        balanceDue: true,
        currency: true,
        requestInvoice: {
          select: {
            policy: { select: { insuranceType: { select: { code: true } } } },
          },
        },
      },
    });
    if (!invoice) throw new NotFoundException('Invoice not found');
    return invoice;
  }

  private async findPayment(id: string, db: any = this.prisma) {
    const payment = await db.incomingPayment.findFirst({
      where: { id, deletedAt: null },
    });
    if (!payment) throw new NotFoundException('Incoming payment not found');
    return payment;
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
        referenceType: 'INCOMING_PAYMENT',
        userId: actor.id,
        description: `${actor.fullname} ${description}`,
      },
    });
  }
}
