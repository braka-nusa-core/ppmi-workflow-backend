import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../common/services/prisma.service';
import { Prisma } from '../generated/prisma/client';
import {
  CalcItemInput,
  calculateInvoice,
  money,
  serializeFigures,
} from './invoice-calculation';
import { todayInJakarta } from './installment-schedule';
import {
  installmentSelect,
  presentInstallments,
} from './invoice-installments.service';
import { InvoiceNumbersService } from './invoice-numbers.service';
import {
  CreateInvoiceDto,
  InvoiceDraftQuery,
  ListInvoicesQuery,
  UpdateInvoiceDto,
} from './invoices.validation';

type Actor = { id: string; fullname: string };
type Currency = 'IDR' | 'USD';
type Tx = Prisma.TransactionClient;

export const DEFAULT_PAYMENT_TERM_DAYS = 14;
export const DEFAULT_PAYMENT_DETAIL = 'FULL PAYMENT';

const DAY_MS = 24 * 60 * 60 * 1000;
const addDays = (date: Date, days: number) =>
  new Date(date.getTime() + days * DAY_MS);

const INVOICE_NUMBER_TAKEN = 'Invoice number is already used';
const MAX_NUMBER_ATTEMPTS = 3;

const isUniqueViolation = (error: unknown) =>
  (error as { code?: string } | null)?.code === 'P2002';

const itemsInclude = {
  where: { deletedAt: null },
  orderBy: { sortOrder: 'asc' },
} as const;

const vesselMaster = {
  select: { id: true, name: true, deletedAt: true },
} as const;

// Where the vessels of a quotation live: P&I lists them per vessel, H&M and
// the other lines keep them as quotation objects.
const quotationVessels = {
  pniQuotation: {
    select: {
      vessels: {
        where: { deletedAt: null },
        orderBy: { sortOrder: 'asc' },
        select: { name: true, vessel: vesselMaster },
      },
    },
  },
  objects: {
    where: { deletedAt: null },
    orderBy: { createdAt: 'asc' },
    select: { data: true, vessel: vesselMaster },
  },
} as const;

type VesselMaster = {
  id: string;
  name: string;
  deletedAt: Date | null;
} | null;

type QuotationVessels = {
  pniQuotation: {
    vessels: { name: string; vessel: VesselMaster }[];
  } | null;
  objects: { data: unknown; vessel: VesselMaster }[];
};

/** A vessel an invoice of the request can be issued for. */
export type VesselCandidate = { vesselId: string | null; name: string };

type VesselChoice = { vesselId: string | null; vesselName: string | null };

const objectName = (data: unknown) => {
  const name = (data as { name?: unknown } | null)?.name;
  return typeof name === 'string' && name.trim() ? name.trim() : null;
};

const sameName = (a: string | null, b: string | null) =>
  !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * The vessels of a quotation, in quotation order. A vessel linked to a live
 * master record carries its id and master name; one without a link (or whose
 * master is deleted) only carries the name typed on the quotation. The same
 * master vessel is listed once.
 */
export function candidateVessels(quotation: QuotationVessels) {
  const pni = quotation.pniQuotation?.vessels ?? [];
  const sources =
    pni.length > 0
      ? pni.map((vessel) => ({ master: vessel.vessel, name: vessel.name }))
      : quotation.objects.map((object) => ({
          master: object.vessel,
          name: objectName(object.data),
        }));

  const seen = new Set<string>();
  const candidates: VesselCandidate[] = [];
  for (const { master, name } of sources) {
    if (master && !master.deletedAt) {
      if (seen.has(master.id)) continue;
      seen.add(master.id);
      candidates.push({ vesselId: master.id, name: master.name });
    } else if (name?.trim()) {
      candidates.push({ vesselId: null, name: name.trim() });
    }
  }
  return candidates;
}

const slotTaken = (vesselId: string | null, invoiceNumber: string) =>
  new BadRequestException(
    vesselId
      ? `An invoice already exists for this vessel in this request for invoice (${invoiceNumber})`
      : `An invoice without a vessel already exists for this request for invoice (${invoiceNumber})`,
  );

@Injectable()
export class InvoicesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly numbers: InvoiceNumbersService,
  ) {}

  async list(query: ListInvoicesQuery) {
    const where: Prisma.InvoiceWhereInput = {
      deletedAt: null,
      ...(query.status && { status: query.status }),
      ...(query.currency && { currency: query.currency }),
      ...(query.requestInvoiceId && {
        requestInvoiceId: query.requestInvoiceId,
      }),
      ...(query.vesselId && { vesselId: query.vesselId }),
      ...(query.q && {
        invoiceNumber: { contains: query.q, mode: 'insensitive' },
      }),
    };

    const [items, total] = await Promise.all([
      this.prisma.invoice.findMany({
        where,
        include: {
          requestInvoice: { select: { id: true, requestNumber: true } },
        },
        orderBy: [{ issueDate: 'desc' }, { createdAt: 'desc' }],
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      this.prisma.invoice.count({ where }),
    ]);

    return { items, total, page: query.page, limit: query.limit };
  }

  async get(id: string) {
    const invoice = await this.prisma.invoice.findFirst({
      where: { id, deletedAt: null },
      include: {
        items: itemsInclude,
        documents: {
          where: { deletedAt: null },
          orderBy: { createdAt: 'asc' },
        },
        installments: {
          where: { deletedAt: null },
          orderBy: { installmentOrder: 'asc' },
          select: installmentSelect,
        },
        requestInvoice: {
          select: {
            id: true,
            requestNumber: true,
            policy: {
              select: {
                policyNumber: true,
                periodStart: true,
                periodEnd: true,
              },
            },
          },
        },
      },
    });
    if (!invoice) throw new NotFoundException('Invoice not found');
    const { policy, ...requestInvoice } = invoice.requestInvoice;

    const paid = await this.prisma.incomingPayment.aggregate({
      where: { invoiceId: id, deletedAt: null, status: 'PAID' },
      _sum: { amount: true },
    });
    const paidAmount = new Prisma.Decimal(paid._sum.amount ?? 0);
    const balanceDue = new Prisma.Decimal(
      invoice.balanceDue ?? invoice.grandTotal ?? 0,
    );

    return {
      ...invoice,
      requestInvoice,
      policy,
      paymentSummary: {
        balanceDue: money(balanceDue),
        paidAmount: money(paidAmount),
        remaining: money(balanceDue.minus(paidAmount)),
      },
      installments: presentInstallments(invoice.installments ?? [], paidAmount),
    };
  }

  preview(dto: CreateInvoiceDto) {
    return serializeFigures(this.figures(dto.currency, dto));
  }

  async draft(requestInvoiceId: string, query: InvoiceDraftQuery = {}) {
    const rfi = await this.findReadyRequestInvoice(requestInvoiceId);

    const policy = await this.prisma.policy.findFirst({
      where: { id: rfi.policyId, deletedAt: null },
      include: {
        quotation: {
          include: {
            client: true,
            insuranceType: true,
            cargoQuotation: true,
            ...quotationVessels,
          },
        },
      },
    });
    if (!policy) throw new NotFoundException('Policy not found');
    const quotation = policy.quotation;
    const cargo = quotation.cargoQuotation;

    const candidates = candidateVessels(quotation);
    const invoices = await this.prisma.invoice.findMany({
      where: { requestInvoiceId, deletedAt: null },
      select: {
        id: true,
        invoiceNumber: true,
        vesselId: true,
        vesselName: true,
      },
    });

    // The vessel asked for, else the first vessel of the quotation that has no
    // invoice yet, else the invoice without a vessel.
    let choice: VesselChoice;
    if (query.vesselId) {
      choice = await this.linkVessel(query.vesselId, candidates);
    } else {
      const open = candidates.find(
        (candidate) =>
          candidate.vesselId &&
          !invoices.some((invoice) => invoice.vesselId === candidate.vesselId),
      );
      choice = open
        ? { vesselId: open.vesselId, vesselName: open.name }
        : {
            vesselId: null,
            vesselName:
              candidates.find((candidate) => !candidate.vesselId)?.name ?? null,
          };
    }
    const taken = invoices.find(
      (invoice) => (invoice.vesselId ?? null) === choice.vesselId,
    );
    if (taken) throw slotTaken(choice.vesselId, taken.invoiceNumber);

    const vessels = candidates.map((candidate) => {
      const invoice = invoices.find((row) =>
        candidate.vesselId
          ? row.vesselId === candidate.vesselId
          : !row.vesselId && sameName(row.vesselName, candidate.name),
      );
      return {
        vesselId: candidate.vesselId,
        name: candidate.name,
        invoiceId: invoice?.id ?? null,
        invoiceNumber: invoice?.invoiceNumber ?? null,
      };
    });

    const currency: Currency =
      quotation.sumInsuredCurrency === 'USD' ? 'USD' : 'IDR';
    const issueDate = todayInJakarta();

    const [leader, bank, invoiceNumber] = await Promise.all([
      this.prisma.policyParticipant.findFirst({
        where: {
          quotationId: quotation.id,
          role: 'LEADER',
          deletedAt: null,
        },
        include: { insuranceCompany: true },
      }),
      this.prisma.bank.findFirst({
        where: { currency, deletedAt: null },
        orderBy: { createdAt: 'asc' },
      }),
      this.numbers.generate(issueDate, quotation.insuranceTypeId),
    ]);

    const description = choice.vesselName ?? quotation.interest ?? '';

    const item: CalcItemInput = {
      description,
      policyNumber: policy.policyNumber,
      voyageFrom: cargo?.voyageFrom ?? null,
      voyageTo: cargo?.voyageTo ?? null,
      subjectInterest: cargo?.interestInsured ?? quotation.interest ?? null,
      sailingStart: policy.periodStart ?? cargo?.etd ?? null,
      sailingEnd: policy.periodEnd ?? cargo?.eta ?? null,
      sumInsured: quotation.sumInsured?.toFixed(2) ?? null,
      // Assumed to already be a percent (0.15 = 0.15%), like InvoiceItem.rate.
      rate: quotation.rate?.toFixed() ?? null,
    };

    return {
      requestInvoiceId,
      policyId: policy.id,
      quotationId: quotation.id,
      vesselId: choice.vesselId,
      vesselName: choice.vesselName,
      vessels,
      invoiceNumber,
      issueDate,
      paymentTermDays: DEFAULT_PAYMENT_TERM_DAYS,
      dueDate: addDays(issueDate, DEFAULT_PAYMENT_TERM_DAYS),
      currency,
      insuranceTypeLabel: quotation.insuranceType.code,
      billToName: quotation.client.name,
      billToAddress: quotation.client.address,
      coverName: leader?.insuranceCompany.name ?? null,
      bankId: bank?.id ?? null,
      paymentDetail: DEFAULT_PAYMENT_DETAIL,
      ...serializeFigures(this.figures(currency, { items: [item] })),
    };
  }

  async create(requestInvoiceId: string, dto: CreateInvoiceDto, actor: Actor) {
    const rfi = await this.findReadyRequestInvoice(requestInvoiceId);

    const figures = this.figures(dto.currency, dto);
    const bank = await this.findBank(dto.bankId);
    const vessel: VesselChoice = dto.vesselId
      ? await this.linkVessel(
          dto.vesselId,
          await this.candidatesOf(rfi.policyId),
        )
      : { vesselId: null, vesselName: dto.vesselName ?? null };

    // A number typed by Finance is used as is and refused when taken. A
    // generated number can lose a race with another invoice issued at the same
    // moment; then the next number is generated and tried again.
    if (dto.invoiceNumber) {
      await this.assertNumberFree(dto.invoiceNumber);
      return this.issue(
        requestInvoiceId,
        dto.invoiceNumber,
        dto,
        figures,
        bank,
        vessel,
        actor,
      );
    }

    const insuranceTypeId = await this.insuranceTypeIdOf(rfi.policyId);
    for (let attempt = 1; ; attempt++) {
      const invoiceNumber = await this.numbers.generate(
        dto.issueDate,
        insuranceTypeId,
      );
      try {
        return await this.issue(
          requestInvoiceId,
          invoiceNumber,
          dto,
          figures,
          bank,
          vessel,
          actor,
        );
      } catch (error) {
        const raced =
          error instanceof BadRequestException &&
          error.message === INVOICE_NUMBER_TAKEN;
        if (!raced || attempt >= MAX_NUMBER_ATTEMPTS) throw error;
      }
    }
  }

  private async issue(
    requestInvoiceId: string,
    invoiceNumber: string,
    dto: CreateInvoiceDto,
    figures: ReturnType<InvoicesService['figures']>,
    bank: Awaited<ReturnType<InvoicesService['findBank']>>,
    vessel: VesselChoice,
    actor: Actor,
  ) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.assertVesselFree(tx, requestInvoiceId, vessel.vesselId);

        const invoice = await tx.invoice.create({
          data: {
            requestInvoiceId,
            invoiceNumber,
            status: 'UNPAID',
            vesselId: vessel.vesselId,
            vesselName: vessel.vesselName,
            issueDate: dto.issueDate,
            dueDate: dto.dueDate ?? addDays(dto.issueDate, dto.paymentTermDays),
            paymentTermDays: dto.paymentTermDays,
            currency: dto.currency,
            insuranceTypeLabel: dto.insuranceTypeLabel,
            billToName: dto.billToName,
            billToAddress: dto.billToAddress,
            coverName: dto.coverName,
            paymentDetail: dto.paymentDetail,
            notes: dto.notes,
            signerName: dto.signerName,
            signerTitle: dto.signerTitle,
            issuedById: actor.id,
            ...this.bankData(bank),
            ...this.amountData(figures),
            items: { create: this.itemRows(figures.items) },
          },
          include: { items: itemsInclude },
        });

        await tx.log.create({
          data: {
            action: 'CREATE',
            referenceId: invoice.id,
            referenceType: 'INVOICE',
            userId: actor.id,
            description: `${actor.fullname} issued invoice ${invoice.invoiceNumber}`,
          },
        });

        return invoice;
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new BadRequestException(INVOICE_NUMBER_TAKEN);
      }
      throw error;
    }
  }

  async update(id: string, dto: UpdateInvoiceDto, actor: Actor) {
    const existing = await this.prisma.invoice.findFirst({
      where: { id, deletedAt: null },
      include: { items: itemsInclude },
    });
    if (!existing) throw new NotFoundException('Invoice not found');

    const payments = await this.prisma.incomingPayment.count({
      where: { invoiceId: id, deletedAt: null },
    });
    if (payments > 0) {
      throw new BadRequestException(
        'Invoice already has payments and can no longer be edited',
      );
    }

    const currency = (dto.currency ?? existing.currency) as Currency;
    const items: CalcItemInput[] =
      dto.items ??
      existing.items.map((item) => ({
        description: item.description,
        policyNumber: item.policyNumber,
        voyageFrom: item.voyageFrom,
        voyageTo: item.voyageTo,
        subjectInterest: item.subjectInterest,
        sailingStart: item.sailingStart,
        sailingEnd: item.sailingEnd,
        sumInsured: item.sumInsured?.toFixed(2) ?? null,
        rate: item.rate?.toFixed() ?? null,
        total: item.total?.toFixed(2) ?? null,
      }));
    const figures = this.figures(currency, {
      items,
      discount: dto.discount ?? existing.discount?.toFixed(2),
      stampDutyPolicyCost:
        dto.stampDutyPolicyCost ?? existing.stampDutyPolicyCost?.toFixed(2),
    });

    if (dto.invoiceNumber && dto.invoiceNumber !== existing.invoiceNumber) {
      await this.assertNumberFree(dto.invoiceNumber);
    }

    // The due date follows the issue date and term unless it is sent explicitly.
    const termChanged =
      dto.issueDate !== undefined || dto.paymentTermDays !== undefined;
    const issueDate = dto.issueDate ?? existing.issueDate;
    const dueDate =
      dto.dueDate ??
      (termChanged && issueDate
        ? addDays(
            issueDate,
            dto.paymentTermDays ??
              existing.paymentTermDays ??
              DEFAULT_PAYMENT_TERM_DAYS,
          )
        : undefined);

    let bankData = {};
    if (dto.bankId !== undefined) {
      bankData = this.bankData(await this.findBank(dto.bankId));
    }

    // With a vessel the printed name always follows the master; a typed name
    // is only kept on an invoice without a vessel.
    let vesselData: Partial<VesselChoice> = {};
    if (dto.vesselId) {
      vesselData = await this.linkVessel(
        dto.vesselId,
        await this.candidatesOf(
          await this.policyIdOf(existing.requestInvoiceId),
        ),
      );
    } else if (dto.vesselId === null) {
      vesselData = { vesselId: null, vesselName: dto.vesselName ?? null };
    } else if (dto.vesselName !== undefined && !existing.vesselId) {
      vesselData = { vesselName: dto.vesselName };
    }
    const vesselMoves =
      vesselData.vesselId !== undefined &&
      vesselData.vesselId !== existing.vesselId;

    try {
      return await this.prisma.$transaction(async (tx) => {
        if (vesselMoves) {
          await this.assertVesselFree(
            tx,
            existing.requestInvoiceId,
            vesselData.vesselId ?? null,
            id,
          );
        }

        if (dto.items) {
          await tx.invoiceItem.updateMany({
            where: { invoiceId: id, deletedAt: null },
            data: { deletedAt: new Date() },
          });
          await tx.invoiceItem.createMany({
            data: this.itemRows(figures.items).map((row) => ({
              ...row,
              invoiceId: id,
            })),
          });
        }

        const invoice = await tx.invoice.update({
          where: { id },
          data: {
            ...(dto.invoiceNumber && { invoiceNumber: dto.invoiceNumber }),
            ...(dto.issueDate && { issueDate: dto.issueDate }),
            ...(dueDate && { dueDate }),
            ...(dto.paymentTermDays !== undefined && {
              paymentTermDays: dto.paymentTermDays,
            }),
            ...(dto.currency && { currency: dto.currency }),
            ...(dto.insuranceTypeLabel !== undefined && {
              insuranceTypeLabel: dto.insuranceTypeLabel,
            }),
            ...(dto.billToName && { billToName: dto.billToName }),
            ...(dto.billToAddress !== undefined && {
              billToAddress: dto.billToAddress,
            }),
            ...(dto.coverName !== undefined && { coverName: dto.coverName }),
            ...(dto.paymentDetail !== undefined && {
              paymentDetail: dto.paymentDetail,
            }),
            ...(dto.notes !== undefined && { notes: dto.notes }),
            ...(dto.signerName !== undefined && { signerName: dto.signerName }),
            ...(dto.signerTitle !== undefined && {
              signerTitle: dto.signerTitle,
            }),
            ...bankData,
            ...vesselData,
            // Amounts are always recomputed so they match the stored items.
            ...this.amountData(figures),
          },
          include: { items: itemsInclude },
        });

        await tx.log.create({
          data: {
            action: 'UPDATE',
            referenceId: id,
            referenceType: 'INVOICE',
            userId: actor.id,
            description: `${actor.fullname} updated invoice ${invoice.invoiceNumber}`,
          },
        });

        return invoice;
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new BadRequestException(INVOICE_NUMBER_TAKEN);
      }
      throw error;
    }
  }

  private figures(
    currency: Currency,
    source: {
      items: CalcItemInput[];
      discount?: string | null;
      stampDutyPolicyCost?: string | null;
    },
  ) {
    const figures = calculateInvoice({
      currency,
      items: source.items,
      discount: source.discount,
      stampDutyPolicyCost: source.stampDutyPolicyCost,
    });
    if (figures.nettPremium.isNegative()) {
      throw new BadRequestException(
        'Discount must not be greater than the gross premium',
      );
    }
    return figures;
  }

  private amountData(figures: ReturnType<typeof calculateInvoice>) {
    return {
      grossPremium: figures.grossPremium.toFixed(2),
      discount: figures.discount.toFixed(2),
      nettPremium: figures.nettPremium.toFixed(2),
      stampDutyPolicyCost: figures.stampDutyPolicyCost.toFixed(2),
      balanceDue: figures.balanceDue.toFixed(2),
      amountInWords: figures.amountInWords,
      // Legacy columns, kept in step with the new ones.
      subtotal: figures.nettPremium.toFixed(2),
      grandTotal: figures.balanceDue.toFixed(2),
      ppn: null,
    };
  }

  private itemRows(items: ReturnType<typeof calculateInvoice>['items']) {
    return items.map((item, index) => ({
      sortOrder: index,
      description: item.description,
      policyNumber: item.policyNumber,
      voyageFrom: item.voyageFrom,
      voyageTo: item.voyageTo,
      subjectInterest: item.subjectInterest,
      sailingStart: item.sailingStart,
      sailingEnd: item.sailingEnd,
      sumInsured: item.sumInsured,
      rate: item.rate,
      total: item.total?.toFixed(2) ?? null,
    }));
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

  private async findBank(bankId?: string | null) {
    if (!bankId) return null;
    const bank = await this.prisma.bank.findFirst({
      where: { id: bankId, deletedAt: null },
    });
    if (!bank) throw new BadRequestException('Bank not found');
    return bank;
  }

  private async findReadyRequestInvoice(id: string) {
    const rfi = await this.prisma.requestInvoice.findFirst({
      where: { id, deletedAt: null },
    });
    if (!rfi) throw new NotFoundException('Request for invoice not found');
    if (rfi.status !== 'READY_FOR_INVOICE') {
      throw new BadRequestException(
        'Request for invoice must be READY_FOR_INVOICE',
      );
    }
    return rfi;
  }

  /**
   * One invoice per vessel within a request, and at most one without a
   * vessel. The row lock on the request makes two invoices issued at the same
   * moment wait for each other, so both cannot pass the check. Must run inside
   * the transaction that writes the invoice.
   */
  private async assertVesselFree(
    tx: Tx,
    requestInvoiceId: string,
    vesselId: string | null,
    exceptInvoiceId?: string,
  ) {
    await tx.requestInvoice.updateMany({
      where: { id: requestInvoiceId },
      data: { updatedAt: new Date() },
    });
    const taken = await tx.invoice.findFirst({
      where: {
        requestInvoiceId,
        deletedAt: null,
        vesselId,
        ...(exceptInvoiceId && { id: { not: exceptInvoiceId } }),
      },
      select: { invoiceNumber: true },
    });
    if (taken) throw slotTaken(vesselId, taken.invoiceNumber);
  }

  /**
   * The vessel must exist in the master. When the quotation lists vessels
   * linked to the master, it must be one of them.
   */
  private async linkVessel(
    vesselId: string,
    candidates: VesselCandidate[],
  ): Promise<VesselChoice> {
    const vessel = await this.prisma.vessel.findFirst({
      where: { id: vesselId, deletedAt: null },
      select: { id: true, name: true },
    });
    if (!vessel) throw new BadRequestException('Vessel not found');

    const linked = candidates.filter((candidate) => candidate.vesselId);
    if (
      linked.length > 0 &&
      !linked.some((candidate) => candidate.vesselId === vessel.id)
    ) {
      throw new BadRequestException(
        'Vessel is not part of the quotation of this request for invoice',
      );
    }
    return { vesselId: vessel.id, vesselName: vessel.name };
  }

  private async candidatesOf(policyId: string) {
    const policy = await this.prisma.policy.findFirst({
      where: { id: policyId },
      select: { quotation: { select: quotationVessels } },
    });
    return policy ? candidateVessels(policy.quotation) : [];
  }

  private async policyIdOf(requestInvoiceId: string) {
    const rfi = await this.prisma.requestInvoice.findFirst({
      where: { id: requestInvoiceId },
      select: { policyId: true },
    });
    if (!rfi) throw new NotFoundException('Request for invoice not found');
    return rfi.policyId;
  }

  private async assertNumberFree(invoiceNumber: string) {
    const used = await this.prisma.invoice.findFirst({
      where: { invoiceNumber },
      select: { id: true },
    });
    if (used) throw new BadRequestException(INVOICE_NUMBER_TAKEN);
  }

  private async insuranceTypeIdOf(policyId: string) {
    const policy = await this.prisma.policy.findFirst({
      where: { id: policyId },
      select: { quotation: { select: { insuranceTypeId: true } } },
    });
    return policy?.quotation.insuranceTypeId ?? null;
  }
}
