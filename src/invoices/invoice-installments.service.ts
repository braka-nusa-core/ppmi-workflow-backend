import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../common/services/prisma.service';
import { Prisma } from '../generated/prisma/client';
import {
  ScheduledInstallment,
  allocateInstallments,
  buildMonthlySchedule,
  todayInJakarta,
} from './installment-schedule';
import { money } from './invoice-calculation';
import {
  GenerateInstallmentsDto,
  ReplaceInstallmentsDto,
} from './invoices.validation';

type Actor = { id: string; fullname: string };
type Db = Prisma.TransactionClient;

const Decimal = Prisma.Decimal;

export const installmentSelect = {
  id: true,
  installmentOrder: true,
  dueDate: true,
  amount: true,
  notes: true,
} as const;

const invoiceSelect = {
  id: true,
  invoiceNumber: true,
  currency: true,
  issueDate: true,
  balanceDue: true,
  grandTotal: true,
  requestInvoice: {
    select: { policy: { select: { periodStart: true } } },
  },
} as const;

type ScheduleInvoice = Prisma.InvoiceGetPayload<{
  select: typeof invoiceSelect;
}>;

type NewInstallment = {
  installmentOrder: number;
  dueDate: Date;
  amount: string;
  notes: string | null;
};

/**
 * The stored schedule with how far each installment is paid, the money
 * received so far applied oldest installment first. Amounts are strings with
 * two decimals.
 */
export function presentInstallments<T extends ScheduledInstallment>(
  rows: T[],
  paidTotal: Prisma.Decimal,
  today = todayInJakarta(),
) {
  return allocateInstallments(rows, paidTotal, today).map((row) => ({
    ...row,
    amount: new Decimal(row.amount ?? 0).toFixed(2),
  }));
}

// Legacy invoices only have grandTotal; it equals balanceDue for new ones.
const balanceOf = (invoice: {
  balanceDue: Prisma.Decimal | null;
  grandTotal: Prisma.Decimal | null;
}) => invoice.balanceDue ?? invoice.grandTotal ?? null;

@Injectable()
export class InvoiceInstallmentsService {
  constructor(private readonly prisma: PrismaService) {}

  async get(invoiceId: string) {
    const invoice = await this.findInvoice(this.prisma, invoiceId);
    return this.view(this.prisma, invoice);
  }

  replace(invoiceId: string, dto: ReplaceInstallmentsDto, actor: Actor) {
    return this.prisma.$transaction(async (tx) => {
      const invoice = await this.lockInvoice(tx, invoiceId);
      const balanceDue = this.requireBalance(invoice);

      const total = dto.installments.reduce(
        (sum, installment) => sum.plus(installment.amount),
        new Decimal(0),
      );
      if (!total.eq(balanceDue)) {
        throw new BadRequestException(
          `Installments total ${total.toFixed(2)} must equal the invoice balance due ${balanceDue.toFixed(2)}`,
        );
      }

      const rows = dto.installments.map((installment, index) => ({
        installmentOrder: index + 1,
        dueDate: installment.dueDate,
        amount: installment.amount,
        notes: installment.notes ?? null,
      }));
      return this.write(
        tx,
        invoice,
        rows,
        actor,
        `${actor.fullname} set ${rows.length} installment(s) on invoice ${invoice.invoiceNumber}`,
      );
    });
  }

  generate(invoiceId: string, dto: GenerateInstallmentsDto, actor: Actor) {
    return this.prisma.$transaction(async (tx) => {
      const invoice = await this.lockInvoice(tx, invoiceId);
      const balanceDue = this.requireBalance(invoice);

      const startDate =
        dto.startDate ??
        invoice.requestInvoice.policy.periodStart ??
        invoice.issueDate;
      if (!startDate) {
        throw new BadRequestException(
          'startDate is required: the policy has no period start and the invoice has no issue date',
        );
      }

      const rows = buildMonthlySchedule(balanceDue, dto.count, startDate).map(
        (row) => ({ ...row, notes: null }),
      );
      return this.write(
        tx,
        invoice,
        rows,
        actor,
        `${actor.fullname} generated ${rows.length} monthly installment(s) on invoice ${invoice.invoiceNumber}`,
      );
    });
  }

  remove(invoiceId: string, actor: Actor) {
    return this.prisma.$transaction(async (tx) => {
      const invoice = await this.lockInvoice(tx, invoiceId);
      const { count } = await tx.invoiceInstallment.updateMany({
        where: { invoiceId, deletedAt: null },
        data: { deletedAt: new Date() },
      });
      if (count > 0) {
        await this.log(
          tx,
          invoice.id,
          actor,
          `${actor.fullname} removed the installment schedule of invoice ${invoice.invoiceNumber}`,
        );
      }
      return this.view(tx, invoice);
    });
  }

  private async write(
    tx: Db,
    invoice: ScheduleInvoice,
    rows: NewInstallment[],
    actor: Actor,
    description: string,
  ) {
    await tx.invoiceInstallment.updateMany({
      where: { invoiceId: invoice.id, deletedAt: null },
      data: { deletedAt: new Date() },
    });
    await tx.invoiceInstallment.createMany({
      data: rows.map((row) => ({ ...row, invoiceId: invoice.id })),
    });
    await this.log(tx, invoice.id, actor, description);
    return this.view(tx, invoice);
  }

  private log(tx: Db, invoiceId: string, actor: Actor, description: string) {
    return tx.log.create({
      data: {
        action: 'UPDATE',
        referenceId: invoiceId,
        referenceType: 'INVOICE',
        userId: actor.id,
        description,
      },
    });
  }

  // Same row lock as incoming payments take, so a schedule change and a
  // payment on the same invoice never interleave.
  private async lockInvoice(tx: Db, invoiceId: string) {
    const { count } = await tx.invoice.updateMany({
      where: { id: invoiceId, deletedAt: null },
      data: { updatedAt: new Date() },
    });
    if (count === 0) throw new NotFoundException('Invoice not found');
    return this.findInvoice(tx, invoiceId);
  }

  private async findInvoice(db: Db, invoiceId: string) {
    const invoice = await db.invoice.findFirst({
      where: { id: invoiceId, deletedAt: null },
      select: invoiceSelect,
    });
    if (!invoice) throw new NotFoundException('Invoice not found');
    return invoice;
  }

  private requireBalance(invoice: ScheduleInvoice) {
    const balanceDue = balanceOf(invoice);
    if (balanceDue === null) {
      throw new BadRequestException(
        'Invoice has no balance due, so it cannot be paid in installments',
      );
    }
    return new Decimal(balanceDue);
  }

  private async view(db: Db, invoice: ScheduleInvoice) {
    const rows = await db.invoiceInstallment.findMany({
      where: { invoiceId: invoice.id, deletedAt: null },
      orderBy: { installmentOrder: 'asc' },
      select: installmentSelect,
    });
    const paid = await db.incomingPayment.aggregate({
      where: { invoiceId: invoice.id, deletedAt: null, status: 'PAID' },
      _sum: { amount: true },
    });

    const balanceDue = balanceOf(invoice);
    const paidAmount = new Decimal(paid._sum.amount ?? 0);
    const scheduledTotal = rows.reduce(
      (sum, row) => sum.plus(row.amount),
      new Decimal(0),
    );

    return {
      invoiceId: invoice.id,
      currency: invoice.currency,
      balanceDue: money(balanceDue),
      paidAmount: paidAmount.toFixed(2),
      scheduledTotal: scheduledTotal.toFixed(2),
      isBalanced: balanceDue !== null && scheduledTotal.eq(balanceDue),
      installments: presentInstallments(rows, paidAmount),
    };
  }
}
