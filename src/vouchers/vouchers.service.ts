import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../common/services/prisma.service';
import { amountInWords } from '../common/utils/amount-in-words';
import { Prisma } from '../generated/prisma/client';
import {
  CreateVoucherDto,
  ListVouchersQuery,
  MarkVoucherPaidDto,
  RejectVoucherDto,
  UpdateVoucherDto,
  VOUCHER_CURRENCIES,
  VOUCHER_TYPES,
} from './vouchers.validation';
import { voucherDocumentSelect } from './voucher-documents.service';

export type Actor = {
  id: string;
  fullname: string;
  role?: 'SUPERADMIN' | 'USER';
};
type Tx = Prisma.TransactionClient;
type VoucherType = (typeof VOUCHER_TYPES)[number];
type VoucherStatus = 'DRAFT' | 'WAITING_APPROVAL' | 'APPROVED' | 'REJECTED';
type Currency = (typeof VOUCHER_CURRENCIES)[number];
type LinkField =
  | 'invoiceId'
  | 'incomingPaymentId'
  | 'outgoingPaymentId'
  | 'outgoingInstallmentId';

export const VOUCHER_NUMBER_TAKEN = 'Voucher number is already used';
export const VOUCHER_NUMBER_CODE = 'PV-PPMI';

/**
 * Number series. Premium and general vouchers share the Payment Voucher series
 * `{NNN}/PV-PPMI/{MM}/{YYYY}`. Operational vouchers and petty cash each have
 * their own, written `{NNN}/OPV-PPMI/{MM}-{YYYY}` and `{NNN}/FIN-PPMI/{MM}-{YYYY}`
 * as on PPMI's forms. Every series restarts each month.
 */
type NumberSeries = {
  code: string;
  monthYear: (mm: string, yyyy: string) => string;
};
const PAYMENT_VOUCHER_SERIES: NumberSeries = {
  code: VOUCHER_NUMBER_CODE,
  monthYear: (mm, yyyy) => `${mm}/${yyyy}`,
};
const NUMBER_SERIES: Record<VoucherType, NumberSeries> = {
  PREMIUM_INSURED: PAYMENT_VOUCHER_SERIES,
  PREMIUM_INSURANCE: PAYMENT_VOUCHER_SERIES,
  GENERAL: PAYMENT_VOUCHER_SERIES,
  OPERATIONAL: { code: 'OPV-PPMI', monthYear: (mm, yyyy) => `${mm}-${yyyy}` },
  PETTY_CASH: { code: 'FIN-PPMI', monthYear: (mm, yyyy) => `${mm}-${yyyy}` },
};

/** Office spending outside the premium flow: no links, description required. */
const OFFICE_TYPES: VoucherType[] = ['GENERAL', 'OPERATIONAL', 'PETTY_CASH'];
const MAX_NUMBER_ATTEMPTS = 3;
const EDITABLE_STATUSES: VoucherStatus[] = ['DRAFT', 'REJECTED'];

const LINK_FIELDS: LinkField[] = [
  'invoiceId',
  'incomingPaymentId',
  'outgoingPaymentId',
  'outgoingInstallmentId',
];
const LINKS_BY_TYPE: Record<VoucherType, LinkField[]> = {
  PREMIUM_INSURED: ['invoiceId', 'incomingPaymentId'],
  PREMIUM_INSURANCE: ['outgoingPaymentId', 'outgoingInstallmentId'],
  GENERAL: [],
  OPERATIONAL: [],
  PETTY_CASH: [],
};

const isUniqueViolation = (error: unknown) =>
  (error as { code?: string } | null)?.code === 'P2002';

// Calendar date in Jakarta (UTC+7) as UTC midnight, like invoices.
const todayInJakarta = () =>
  new Date(
    new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' }),
  );

const voucherInclude = {
  invoice: {
    select: {
      id: true,
      invoiceNumber: true,
      billToName: true,
      vesselName: true,
      currency: true,
      balanceDue: true,
      status: true,
    },
  },
  incomingPayment: {
    select: {
      id: true,
      receiptNumber: true,
      paymentDate: true,
      amount: true,
      currency: true,
      status: true,
    },
  },
  outgoingPayment: {
    select: {
      id: true,
      amount: true,
      currency: true,
      status: true,
      policyParticipant: {
        select: {
          insuranceCompany: { select: { id: true, name: true } },
          policy: { select: { policyNumber: true } },
          quotation: { select: { policy: { select: { policyNumber: true } } } },
        },
      },
    },
  },
  outgoingInstallment: {
    select: {
      id: true,
      installmentOrder: true,
      amount: true,
      dueDate: true,
      paymentDate: true,
    },
  },
  documents: {
    where: { deletedAt: null },
    orderBy: { createdAt: 'asc' },
    select: voucherDocumentSelect,
  },
} satisfies Prisma.VoucherInclude;

type VoucherWithLinks = Prisma.VoucherGetPayload<{
  include: typeof voucherInclude;
}>;

/** Fields a create or an update resolves into, before the bank snapshot. */
type VoucherInput = {
  type: VoucherType;
  dueDate: Date | null;
  currency?: string | null;
  amount?: string | null;
  payee?: string | null;
  description?: string | null;
} & Partial<Record<LinkField, string | null>>;

@Injectable()
export class VouchersService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: ListVouchersQuery) {
    const where: Prisma.VoucherWhereInput = {
      deletedAt: null,
      ...(query.type && { type: query.type }),
      ...(query.status && { status: query.status }),
      ...(query.currency && { currency: query.currency }),
      ...(query.invoiceId && { invoiceId: query.invoiceId }),
      ...(query.outgoingPaymentId && {
        outgoingPaymentId: query.outgoingPaymentId,
      }),
      ...((query.voucherDateFrom || query.voucherDateTo) && {
        voucherDate: {
          ...(query.voucherDateFrom && { gte: query.voucherDateFrom }),
          ...(query.voucherDateTo && { lte: query.voucherDateTo }),
        },
      }),
      ...((query.dueDateFrom || query.dueDateTo) && {
        dueDate: {
          ...(query.dueDateFrom && { gte: query.dueDateFrom }),
          ...(query.dueDateTo && { lte: query.dueDateTo }),
        },
      }),
      ...(query.q && {
        OR: [
          { voucherNumber: { contains: query.q, mode: 'insensitive' } },
          { payee: { contains: query.q, mode: 'insensitive' } },
          { description: { contains: query.q, mode: 'insensitive' } },
        ],
      }),
    };

    const [items, total] = await Promise.all([
      this.prisma.voucher.findMany({
        where,
        include: voucherInclude,
        orderBy: [{ voucherDate: 'desc' }, { createdAt: 'desc' }],
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      this.prisma.voucher.count({ where }),
    ]);

    return {
      items: items.map((item) => this.present(item)),
      total,
      page: query.page,
      limit: query.limit,
    };
  }

  async get(id: string) {
    return this.present(await this.findVoucher(id));
  }

  /**
   * Next number in the series of `type` for the month of `voucherDate`, for
   * example `{NNN}/PV-PPMI/{MM}/{YYYY}`. Soft-deleted vouchers and numbers typed
   * by hand on another type count too, because the number stays unique.
   */
  async generateNumber(voucherDate: Date, type: VoucherType = 'GENERAL') {
    const month = String(voucherDate.getUTCMonth() + 1).padStart(2, '0');
    const year = String(voucherDate.getUTCFullYear());
    const series = NUMBER_SERIES[type];
    const suffix = `/${series.code}/${series.monthYear(month, year)}`;

    const existing = await this.prisma.voucher.findMany({
      where: { voucherNumber: { endsWith: suffix } },
      select: { voucherNumber: true },
    });

    const pattern = new RegExp(`^(\\d+)${suffix.replace(/[/-]/g, '\\$&')}$`);
    let highest = 0;
    for (const { voucherNumber } of existing) {
      const match = pattern.exec(voucherNumber);
      if (match) highest = Math.max(highest, parseInt(match[1], 10));
    }

    return `${String(highest + 1).padStart(3, '0')}${suffix}`;
  }

  async create(dto: CreateVoucherDto, actor: Actor) {
    const voucherDate = dto.voucherDate ?? todayInJakarta();
    const resolved = await this.resolve({
      type: dto.type,
      dueDate: this.checkedDueDate(dto.type, dto.dueDate),
      currency: dto.currency,
      amount: dto.amount,
      payee: dto.payee,
      description: dto.description,
      ...this.checkedLinks(dto.type, dto, {}),
    });
    const bank = this.bankData(await this.findBank(dto.bankId));

    const data = {
      type: dto.type,
      status: 'DRAFT' as const,
      voucherDate,
      ...resolved,
      ...bank,
      signedByName: dto.signedByName ?? actor.fullname,
      acknowledgedByName: dto.acknowledgedByName ?? null,
      createdById: actor.id,
    };

    // A number typed by Finance is used as is and refused when taken. A
    // generated number can lose a race with another voucher made at the same
    // moment; then the next number is generated and tried again.
    if (dto.voucherNumber) {
      await this.assertNumberFree(dto.voucherNumber);
      return this.insert(dto.voucherNumber, data, actor);
    }

    for (let attempt = 1; ; attempt++) {
      const voucherNumber = await this.generateNumber(voucherDate, dto.type);
      try {
        return await this.insert(voucherNumber, data, actor);
      } catch (error) {
        const raced =
          error instanceof BadRequestException &&
          error.message === VOUCHER_NUMBER_TAKEN;
        if (!raced || attempt >= MAX_NUMBER_ATTEMPTS) throw error;
      }
    }
  }

  private async insert(
    voucherNumber: string,
    data: Omit<Prisma.VoucherUncheckedCreateInput, 'voucherNumber'>,
    actor: Actor,
  ) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const voucher = await tx.voucher.create({
          data: { ...data, voucherNumber },
          include: voucherInclude,
        });

        await this.writeLog(
          tx,
          'CREATE',
          voucher.id,
          actor,
          `${actor.fullname} created ${voucher.type} voucher ${voucher.voucherNumber}`,
        );

        return this.present(voucher);
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new BadRequestException(VOUCHER_NUMBER_TAKEN);
      }
      throw error;
    }
  }

  async update(id: string, dto: UpdateVoucherDto, actor: Actor) {
    const existing = await this.findVoucher(id);
    this.assertEditable(existing.status);

    const type = dto.type ?? existing.type;
    if (NUMBER_SERIES[type] !== NUMBER_SERIES[existing.type]) {
      throw new BadRequestException(
        `A ${existing.type} voucher cannot become ${type}: they use different number series, so create a new voucher`,
      );
    }
    const links = this.checkedLinks(type, dto, existing);
    const relinked =
      type !== existing.type ||
      LINK_FIELDS.some((field) => (links[field] ?? null) !== existing[field]);
    // Amount, currency and payee follow new links unless they are sent too.
    const keep = !relinked || LINKS_BY_TYPE[type].length === 0;
    const pick = <T>(sent: T | undefined, current: T) =>
      sent !== undefined ? sent : keep ? current : undefined;

    const resolved = await this.resolve({
      type,
      dueDate: this.checkedDueDate(
        type,
        dto.dueDate !== undefined ? dto.dueDate : existing.dueDate,
        dto.dueDate === undefined,
      ),
      currency: pick(dto.currency, existing.currency),
      amount: pick(dto.amount, existing.amount.toFixed(2)),
      payee: pick(dto.payee, existing.payee),
      description:
        dto.description !== undefined ? dto.description : existing.description,
      ...links,
    });

    if (dto.voucherNumber && dto.voucherNumber !== existing.voucherNumber) {
      await this.assertNumberFree(dto.voucherNumber);
    }
    const bank =
      dto.bankId !== undefined
        ? this.bankData(await this.findBank(dto.bankId))
        : {};

    try {
      return await this.prisma.$transaction(async (tx) => {
        const updated = await tx.voucher.updateMany({
          where: { id, deletedAt: null, status: existing.status },
          data: {
            type,
            ...(dto.voucherNumber && { voucherNumber: dto.voucherNumber }),
            ...(dto.voucherDate && { voucherDate: dto.voucherDate }),
            ...resolved,
            ...bank,
            ...(dto.signedByName !== undefined && {
              signedByName: dto.signedByName ?? actor.fullname,
            }),
            ...(dto.acknowledgedByName !== undefined && {
              acknowledgedByName: dto.acknowledgedByName,
            }),
          },
        });
        this.assertChanged(updated.count);

        const voucher = await this.reload(tx, id);
        await this.writeLog(
          tx,
          'UPDATE',
          id,
          actor,
          `${actor.fullname} updated voucher ${voucher.voucherNumber}`,
        );
        return voucher;
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new BadRequestException(VOUCHER_NUMBER_TAKEN);
      }
      throw error;
    }
  }

  async delete(id: string, actor: Actor) {
    const existing = await this.findVoucher(id);
    if (!EDITABLE_STATUSES.includes(existing.status)) {
      throw new BadRequestException(
        'Voucher can only be deleted in DRAFT or REJECTED status',
      );
    }

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.voucher.updateMany({
        where: { id, deletedAt: null, status: existing.status },
        data: { deletedAt: new Date() },
      });
      this.assertChanged(updated.count);

      await this.writeLog(
        tx,
        'DELETE',
        id,
        actor,
        `${actor.fullname} deleted voucher ${existing.voucherNumber}`,
      );
      return { id };
    });
  }

  async submit(id: string, actor: Actor) {
    const existing = await this.findVoucher(id);
    if (!EDITABLE_STATUSES.includes(existing.status)) {
      throw new BadRequestException(
        'Voucher can only be submitted in DRAFT or REJECTED status',
      );
    }

    return this.transition(
      id,
      existing.status,
      {
        status: 'WAITING_APPROVAL',
        submittedAt: new Date(),
        rejectionNotes: null,
      },
      actor,
      'UPDATE',
      `${actor.fullname} submitted voucher ${existing.voucherNumber} for approval`,
    );
  }

  async approve(id: string, actor: Actor) {
    const existing = await this.findWaiting(id);
    if (actor.role !== 'SUPERADMIN' && existing.createdById === actor.id) {
      throw new ForbiddenException(
        'A voucher cannot be approved by the user who made it',
      );
    }

    return this.transition(
      id,
      'WAITING_APPROVAL',
      {
        status: 'APPROVED',
        approvedById: actor.id,
        approvedByName: actor.fullname,
        approvedAt: new Date(),
      },
      actor,
      'APPROVE',
      `${actor.fullname} approved voucher ${existing.voucherNumber}`,
    );
  }

  async reject(id: string, dto: RejectVoucherDto, actor: Actor) {
    const existing = await this.findWaiting(id);

    return this.transition(
      id,
      'WAITING_APPROVAL',
      { status: 'REJECTED', rejectionNotes: dto.notes },
      actor,
      'REJECT',
      `${actor.fullname} rejected voucher ${existing.voucherNumber}: ${dto.notes}`,
    );
  }

  async markPaid(id: string, dto: MarkVoucherPaidDto, actor: Actor) {
    const existing = await this.findVoucher(id);
    if (!OFFICE_TYPES.includes(existing.type)) {
      throw new BadRequestException(
        'Only GENERAL, OPERATIONAL and PETTY_CASH vouchers can be marked as paid',
      );
    }
    if (existing.status !== 'APPROVED') {
      throw new BadRequestException(
        'Only an APPROVED voucher can be marked as paid',
      );
    }
    if (existing.paidAt) {
      throw new BadRequestException('Voucher is already marked as paid');
    }

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.voucher.updateMany({
        where: { id, deletedAt: null, status: 'APPROVED', paidAt: null },
        data: { paidAt: dto.paidAt },
      });
      this.assertChanged(updated.count);

      await this.writeLog(
        tx,
        'UPDATE',
        id,
        actor,
        `${actor.fullname} marked voucher ${existing.voucherNumber} as paid`,
      );
      return this.reload(tx, id);
    });
  }

  private async transition(
    id: string,
    from: VoucherStatus,
    data: Prisma.VoucherUncheckedUpdateManyInput,
    actor: Actor,
    action: 'UPDATE' | 'APPROVE' | 'REJECT',
    description: string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.voucher.updateMany({
        where: { id, deletedAt: null, status: from },
        data,
      });
      this.assertChanged(updated.count);

      await this.writeLog(tx, action, id, actor, description);
      return this.reload(tx, id);
    });
  }

  /**
   * Checks the links against the type, loads them, fills the defaults the
   * links imply and computes the amount in words.
   */
  private async resolve(input: VoucherInput) {
    let currency = input.currency ?? null;
    let amount = input.amount ?? null;
    let payee = input.payee ?? null;
    const description = input.description ?? null;

    if (input.type === 'PREMIUM_INSURED') {
      if (!input.invoiceId) {
        throw new BadRequestException(
          'invoiceId is required for PREMIUM_INSURED vouchers',
        );
      }
      const invoice = await this.prisma.invoice.findFirst({
        where: { id: input.invoiceId, deletedAt: null },
        select: {
          id: true,
          currency: true,
          balanceDue: true,
          grandTotal: true,
          billToName: true,
        },
      });
      if (!invoice) throw new BadRequestException('Invoice not found');

      let paymentAmount: Prisma.Decimal | null = null;
      if (input.incomingPaymentId) {
        const payment = await this.prisma.incomingPayment.findFirst({
          where: { id: input.incomingPaymentId, deletedAt: null },
          select: { invoiceId: true, amount: true },
        });
        if (!payment) {
          throw new BadRequestException('Incoming payment not found');
        }
        if (payment.invoiceId !== invoice.id) {
          throw new BadRequestException(
            'Incoming payment does not belong to the invoice',
          );
        }
        paymentAmount = payment.amount;
      }

      currency ??= invoice.currency;
      amount ??=
        (paymentAmount ?? invoice.balanceDue ?? invoice.grandTotal)?.toFixed(
          2,
        ) ?? null;
      payee ??= invoice.billToName;
    }

    if (input.type === 'PREMIUM_INSURANCE') {
      if (!input.outgoingPaymentId) {
        throw new BadRequestException(
          'outgoingPaymentId is required for PREMIUM_INSURANCE vouchers',
        );
      }
      const payment = await this.prisma.outgoingPayment.findFirst({
        where: { id: input.outgoingPaymentId, deletedAt: null },
        select: {
          id: true,
          amount: true,
          currency: true,
          policyParticipant: {
            select: { insuranceCompany: { select: { name: true } } },
          },
        },
      });
      if (!payment) throw new BadRequestException('Outgoing payment not found');

      let installmentAmount: Prisma.Decimal | null = null;
      if (input.outgoingInstallmentId) {
        const installment = await this.prisma.outgoingInstallment.findFirst({
          where: { id: input.outgoingInstallmentId, deletedAt: null },
          select: { outgoingPaymentId: true, amount: true },
        });
        if (!installment) {
          throw new BadRequestException('Outgoing installment not found');
        }
        if (installment.outgoingPaymentId !== payment.id) {
          throw new BadRequestException(
            'Outgoing installment does not belong to the outgoing payment',
          );
        }
        installmentAmount = installment.amount;
      }

      currency ??= payment.currency;
      amount ??= (installmentAmount ?? payment.amount)?.toFixed(2) ?? null;
      payee ??= payment.policyParticipant.insuranceCompany.name;
    }

    if (input.type === 'GENERAL' && !payee) {
      throw new BadRequestException('payee is required for GENERAL vouchers');
    }
    if (OFFICE_TYPES.includes(input.type) && !description) {
      throw new BadRequestException(
        `description is required for ${input.type} vouchers`,
      );
    }
    // Operational vouchers and petty cash are kept in Rupiah unless sent otherwise.
    if (input.type === 'OPERATIONAL' || input.type === 'PETTY_CASH') {
      currency ??= 'IDR';
    }

    if (!currency) throw new BadRequestException('currency is required');
    if (!VOUCHER_CURRENCIES.includes(currency as Currency)) {
      throw new BadRequestException('Currency must be IDR or USD');
    }
    if (!amount) throw new BadRequestException('amount is required');
    const value = new Prisma.Decimal(amount);
    if (value.lte(0)) {
      throw new BadRequestException('Amount must be greater than 0');
    }

    return {
      dueDate: input.dueDate,
      currency,
      amount: value.toFixed(2),
      amountInWords: amountInWords(value, currency as Currency),
      payee,
      description,
      ...this.linkData(input),
    };
  }

  /** Every link column, with those the type does not use set to null. */
  private linkData(input: VoucherInput) {
    const allowed = LINKS_BY_TYPE[input.type];
    return Object.fromEntries(
      LINK_FIELDS.map((field) => [
        field,
        allowed.includes(field) ? (input[field] ?? null) : null,
      ]),
    ) as Record<LinkField, string | null>;
  }

  /**
   * Links sent for the wrong type are refused. On update, stored links the
   * (possibly new) type does not use are dropped instead of refused.
   */
  private checkedLinks(
    type: VoucherType,
    sent: Partial<Record<LinkField, string | null>>,
    current: Partial<Record<LinkField, string | null>>,
  ) {
    const allowed = LINKS_BY_TYPE[type];
    const links: Partial<Record<LinkField, string | null>> = {};
    for (const field of LINK_FIELDS) {
      if (!allowed.includes(field)) {
        if (sent[field]) {
          throw new BadRequestException(
            `${field} is not allowed for ${type} vouchers`,
          );
        }
        continue;
      }
      links[field] =
        sent[field] !== undefined ? sent[field] : (current[field] ?? null);
    }
    return links;
  }

  /** Only GENERAL vouchers keep a due date; a stored one is dropped otherwise. */
  private checkedDueDate(
    type: VoucherType,
    dueDate: Date | null | undefined,
    stored = false,
  ) {
    if (type === 'GENERAL') return dueDate ?? null;
    if (dueDate && !stored) {
      throw new BadRequestException(
        'Only GENERAL vouchers can have a due date',
      );
    }
    return null;
  }

  private present(voucher: VoucherWithLinks) {
    const { outgoingPayment, ...rest } = voucher;
    const participant = outgoingPayment?.policyParticipant;

    return {
      ...rest,
      amountInWords:
        rest.amountInWords ??
        amountInWords(rest.amount, rest.currency as Currency),
      outgoingPayment: outgoingPayment && {
        id: outgoingPayment.id,
        amount: outgoingPayment.amount,
        currency: outgoingPayment.currency,
        status: outgoingPayment.status,
        insurerName: participant?.insuranceCompany.name ?? null,
        policyNumber:
          participant?.policy?.policyNumber ??
          participant?.quotation.policy?.policyNumber ??
          null,
      },
    };
  }

  private async reload(tx: Tx, id: string) {
    const voucher = await tx.voucher.findFirst({
      where: { id },
      include: voucherInclude,
    });
    if (!voucher) throw new NotFoundException('Voucher not found');
    return this.present(voucher);
  }

  private async findVoucher(id: string) {
    const voucher = await this.prisma.voucher.findFirst({
      where: { id, deletedAt: null },
      include: voucherInclude,
    });
    if (!voucher) throw new NotFoundException('Voucher not found');
    return voucher;
  }

  private async findWaiting(id: string) {
    const voucher = await this.findVoucher(id);
    if (voucher.status !== 'WAITING_APPROVAL') {
      throw new BadRequestException(
        'Only a voucher in WAITING_APPROVAL status can be approved or rejected',
      );
    }
    return voucher;
  }

  private assertEditable(status: VoucherStatus) {
    if (!EDITABLE_STATUSES.includes(status)) {
      throw new BadRequestException(
        'Voucher can only be changed in DRAFT or REJECTED status',
      );
    }
  }

  private assertChanged(count: number) {
    if (count !== 1) {
      throw new BadRequestException(
        'Voucher changed concurrently; retry the request',
      );
    }
  }

  private async assertNumberFree(voucherNumber: string) {
    const used = await this.prisma.voucher.findFirst({
      where: { voucherNumber },
      select: { id: true },
    });
    if (used) throw new BadRequestException(VOUCHER_NUMBER_TAKEN);
  }

  private async findBank(bankId?: string | null) {
    if (!bankId) return null;
    const bank = await this.prisma.bank.findFirst({
      where: { id: bankId, deletedAt: null },
    });
    if (!bank) throw new BadRequestException('Bank not found');
    return bank;
  }

  private bankData(
    bank: {
      id: string;
      name: string;
      accountName: string | null;
      accountNumber: string | null;
    } | null,
  ) {
    return {
      bankId: bank?.id ?? null,
      bankName: bank?.name ?? null,
      bankAccountName: bank?.accountName ?? null,
      bankAccountNumber: bank?.accountNumber ?? null,
    };
  }

  private writeLog(
    tx: Pick<Tx, 'log'>,
    action: 'CREATE' | 'UPDATE' | 'DELETE' | 'APPROVE' | 'REJECT',
    referenceId: string,
    actor: Actor,
    description: string,
  ) {
    return tx.log.create({
      data: {
        action,
        referenceId,
        referenceType: 'VOUCHER',
        userId: actor.id,
        description,
      },
    });
  }
}
