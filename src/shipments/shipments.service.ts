import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { extname } from 'path';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../common/services/prisma.service';
import { StorageService } from '../common/services/storage.service';
import { buildShipmentChecklist } from './shipments.constants';
import {
  CreateShipmentDocumentDto,
  CreateShipmentDto,
  DeliverShipmentDto,
  ListShipmentsQuery,
  UpdateShipmentDto,
} from './shipments.validation';

type Actor = { id: string; fullname: string };
type Client = PrismaService | Prisma.TransactionClient;

// The first linked invoice is exposed as `invoice` for older clients.
const invoiceLinks = {
  orderBy: [{ createdAt: 'asc' }, { invoice: { invoiceNumber: 'asc' } }],
  select: {
    invoice: {
      select: {
        id: true,
        invoiceNumber: true,
        status: true,
        vesselName: true,
      },
    },
  },
} satisfies Prisma.Shipment$invoicesArgs;

const detailInclude = {
  invoices: invoiceLinks,
  documents: {
    where: { deletedAt: null },
    orderBy: { createdAt: 'asc' },
  },
} satisfies Prisma.ShipmentInclude;

type InvoiceSummary = {
  id: string;
  invoiceNumber: string;
  status: string;
  vesselName: string | null;
};

const COMPLETED_MESSAGE = 'A completed shipment cannot be changed';
const LOCKED_DOCUMENTS_MESSAGE =
  'Documents of a completed shipment cannot be changed';

@Injectable()
export class ShipmentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  async list(query: ListShipmentsQuery) {
    const where: Prisma.ShipmentWhereInput = {
      deletedAt: null,
      ...(query.status && { status: query.status }),
      ...(query.invoiceId && {
        invoices: { some: { invoiceId: query.invoiceId } },
      }),
    };

    const [rows, total] = await Promise.all([
      this.prisma.shipment.findMany({
        where,
        include: { invoices: invoiceLinks },
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      this.prisma.shipment.count({ where }),
    ]);

    const items = rows.map((row) => {
      const invoices = row.invoices.map((link) => link.invoice);
      const first = invoices[0];
      return {
        ...row,
        invoices,
        invoice: first
          ? { id: first.id, invoiceNumber: first.invoiceNumber }
          : null,
      };
    });

    return { items, total, page: query.page, limit: query.limit };
  }

  async get(id: string) {
    const shipment = await this.loadDetail(this.prisma, id);
    if (!shipment) throw new NotFoundException('Shipment not found');
    return shipment;
  }

  /** POST /invoices/:invoiceId/shipments: a shipment for one invoice. */
  async createForInvoice(
    invoiceId: string,
    dto: CreateShipmentDto,
    actor: Actor,
  ) {
    const invoice = await this.prisma.invoice.findFirst({
      where: { id: invoiceId, deletedAt: null },
      select: { id: true },
    });
    if (!invoice) throw new NotFoundException('Invoice not found');

    return this.create({ ...dto, invoiceIds: [invoiceId] }, actor);
  }

  // No payment or policy gate: PPMI ships with or without the signed policy.
  async create(
    dto: CreateShipmentDto & { invoiceIds: string[] },
    actor: Actor,
  ) {
    const invoices = await this.findInvoices(dto.invoiceIds);

    return this.prisma.$transaction(async (tx) => {
      const shipment = await tx.shipment.create({
        data: {
          courier: dto.courier,
          trackingNumber: dto.trackingNumber,
          shipmentDate: dto.shipmentDate,
          receiver: dto.receiver,
          receiverAddress: dto.receiverAddress,
          notes: dto.notes,
          status: 'SHIPPED',
        },
      });

      await tx.shipmentInvoice.createMany({
        data: invoices.map((invoice) => ({
          shipmentId: shipment.id,
          invoiceId: invoice.id,
        })),
      });

      await this.log(
        tx,
        'CREATE',
        shipment.id,
        actor,
        `created shipment for ${this.describeInvoices(invoices)}`,
      );

      return this.loadDetail(tx, shipment.id);
    });
  }

  async addInvoices(id: string, invoiceIds: string[], actor: Actor) {
    const existing = await this.findShipment(id);
    if (existing.status === 'COMPLETED') {
      throw new BadRequestException(COMPLETED_MESSAGE);
    }
    const invoices = await this.findInvoices(invoiceIds);

    return this.prisma.$transaction(async (tx) => {
      await this.lockEditable(tx, id, COMPLETED_MESSAGE);

      const linked = await tx.shipmentInvoice.findMany({
        where: { shipmentId: id, invoiceId: { in: invoiceIds } },
        select: { invoiceId: true },
      });
      const linkedIds = new Set(linked.map((link) => link.invoiceId));
      const added = invoices.filter((invoice) => !linkedIds.has(invoice.id));

      if (added.length > 0) {
        await tx.shipmentInvoice.createMany({
          data: added.map((invoice) => ({
            shipmentId: id,
            invoiceId: invoice.id,
          })),
          skipDuplicates: true,
        });
        await this.log(
          tx,
          'UPDATE',
          id,
          actor,
          `added ${this.describeInvoices(added)} to shipment`,
        );
      }

      return this.loadDetail(tx, id);
    });
  }

  async removeInvoice(id: string, invoiceId: string, actor: Actor) {
    const existing = await this.findShipment(id);
    if (existing.status === 'COMPLETED') {
      throw new BadRequestException(COMPLETED_MESSAGE);
    }

    return this.prisma.$transaction(async (tx) => {
      // The row lock also serialises concurrent removals of the last invoices.
      await this.lockEditable(tx, id, COMPLETED_MESSAGE);

      const link = await tx.shipmentInvoice.findUnique({
        where: { shipmentId_invoiceId: { shipmentId: id, invoiceId } },
        select: { invoice: { select: { invoiceNumber: true } } },
      });
      if (!link) {
        throw new NotFoundException('Invoice is not part of this shipment');
      }

      const remaining = await tx.shipmentInvoice.count({
        where: { shipmentId: id },
      });
      if (remaining <= 1) {
        throw new BadRequestException(
          'A shipment must keep at least one invoice',
        );
      }

      await tx.shipmentInvoice.delete({
        where: { shipmentId_invoiceId: { shipmentId: id, invoiceId } },
      });
      await this.log(
        tx,
        'DELETE',
        id,
        actor,
        `removed invoice ${link.invoice.invoiceNumber} from shipment`,
      );

      return this.loadDetail(tx, id);
    });
  }

  async update(id: string, dto: UpdateShipmentDto, actor: Actor) {
    const existing = await this.findShipment(id);
    if (existing.status === 'COMPLETED') {
      throw new BadRequestException(COMPLETED_MESSAGE);
    }

    return this.prisma.$transaction(async (tx) => {
      // Guarded by status so a concurrent completion cannot be overwritten.
      const { count } = await tx.shipment.updateMany({
        where: { id, deletedAt: null, status: { not: 'COMPLETED' } },
        data: {
          ...(dto.courier !== undefined && { courier: dto.courier }),
          ...(dto.trackingNumber !== undefined && {
            trackingNumber: dto.trackingNumber,
          }),
          ...(dto.shipmentDate !== undefined && {
            shipmentDate: dto.shipmentDate,
          }),
          ...(dto.receiver !== undefined && { receiver: dto.receiver }),
          ...(dto.receiverAddress !== undefined && {
            receiverAddress: dto.receiverAddress,
          }),
          ...(dto.notes !== undefined && { notes: dto.notes }),
        },
      });
      if (count === 0) {
        throw new BadRequestException(COMPLETED_MESSAGE);
      }

      await this.log(tx, 'UPDATE', id, actor, 'updated shipment');
      return this.loadDetail(tx, id);
    });
  }

  async deliver(id: string, dto: DeliverShipmentDto, actor: Actor) {
    const existing = await this.findShipment(id);
    if (existing.status !== 'SHIPPED') {
      throw new BadRequestException('Only a shipped shipment can be delivered');
    }

    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.shipment.updateMany({
        where: { id, status: 'SHIPPED', deletedAt: null },
        data: {
          status: 'DELIVERED',
          receivedDate: dto.receivedDate,
          ...(dto.receiver !== undefined && { receiver: dto.receiver }),
        },
      });
      if (count === 0) {
        throw new BadRequestException(
          'Shipment status changed, please reload and try again',
        );
      }

      await this.log(tx, 'UPDATE', id, actor, 'marked shipment as DELIVERED');
      return this.loadDetail(tx, id);
    });
  }

  /**
   * Completion needs every invoice paid, every underwriter of their policies
   * paid in full and the required documents. The checks run after the status
   * change inside the transaction, so a document or invoice removed at the
   * same moment either waits for this row lock or makes the completion fail.
   */
  async complete(id: string, actor: Actor) {
    const existing = await this.findShipment(id);
    if (existing.status !== 'DELIVERED') {
      throw new BadRequestException(
        'Only a delivered shipment can be completed',
      );
    }

    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.shipment.updateMany({
        where: { id, status: 'DELIVERED', deletedAt: null },
        data: { status: 'COMPLETED' },
      });
      if (count === 0) {
        throw new BadRequestException(
          'Shipment status changed, please reload and try again',
        );
      }

      const { problems, invoiceNumbers } = await this.findCompletionProblems(
        tx,
        id,
      );
      if (problems.length > 0) {
        // Throwing rolls the status change back.
        throw new BadRequestException(
          `Shipment cannot be completed: ${problems.join('; ')}`,
        );
      }

      const label = invoiceNumbers.length === 1 ? 'invoice' : 'invoices';
      await this.log(
        tx,
        'UPDATE',
        id,
        actor,
        `marked shipment of ${label} ${invoiceNumbers.join(', ')} as COMPLETED`,
      );
      return this.loadDetail(tx, id);
    });
  }

  async addDocument(
    id: string,
    dto: CreateShipmentDocumentDto,
    file: Express.Multer.File,
    actor: Actor,
  ) {
    const existing = await this.findShipment(id);
    if (existing.status === 'COMPLETED') {
      throw new BadRequestException(LOCKED_DOCUMENTS_MESSAGE);
    }

    const key = `shipments/${id}/${randomUUID()}${extname(file.originalname)}`;
    const url = await this.storage.upload(key, file.buffer, file.mimetype);

    return this.prisma.$transaction(async (tx) => {
      await this.lockEditable(tx, id, LOCKED_DOCUMENTS_MESSAGE);

      const document = await tx.shipmentDocument.create({
        data: {
          shipmentId: id,
          documentType: dto.documentType,
          fileName: file.originalname,
          url,
        },
      });

      await this.log(
        tx,
        'CREATE',
        id,
        actor,
        `uploaded ${dto.documentType} document ${file.originalname} to shipment`,
      );
      return document;
    });
  }

  async deleteDocument(id: string, documentId: string, actor: Actor) {
    const existing = await this.findShipment(id);
    if (existing.status === 'COMPLETED') {
      throw new BadRequestException(LOCKED_DOCUMENTS_MESSAGE);
    }
    const document = await this.prisma.shipmentDocument.findFirst({
      where: { id: documentId, shipmentId: id, deletedAt: null },
    });
    if (!document) throw new NotFoundException('Shipment document not found');

    return this.prisma.$transaction(async (tx) => {
      await this.lockEditable(tx, id, LOCKED_DOCUMENTS_MESSAGE);

      await tx.shipmentDocument.update({
        where: { id: documentId },
        data: { deletedAt: new Date() },
      });

      await this.log(
        tx,
        'DELETE',
        id,
        actor,
        `deleted document ${document.fileName ?? documentId} from shipment`,
      );
      return { id: documentId };
    });
  }

  private async findCompletionProblems(tx: Client, id: string) {
    const links = await tx.shipmentInvoice.findMany({
      where: { shipmentId: id },
      orderBy: { createdAt: 'asc' },
      select: {
        invoice: {
          select: {
            invoiceNumber: true,
            status: true,
            requestInvoice: {
              select: {
                policy: {
                  select: { id: true, quotationId: true, policyNumber: true },
                },
              },
            },
          },
        },
      },
    });
    const documents = await tx.shipmentDocument.findMany({
      where: { shipmentId: id, deletedAt: null },
      select: { documentType: true },
    });

    const problems: string[] = [];
    const invoices = links.map((link) => link.invoice);
    if (invoices.length === 0) problems.push('the shipment has no invoices');

    for (const invoice of invoices) {
      if (invoice.status !== 'PAID') {
        problems.push(
          `invoice ${invoice.invoiceNumber} is not paid (status ${invoice.status})`,
        );
      }
    }

    // Several invoices (one per vessel) often share one policy: check it once.
    const policies = new Map<string, string>();
    for (const invoice of invoices) {
      const policy = invoice.requestInvoice.policy;
      policies.set(policy.quotationId, policy.policyNumber);
    }

    const participants =
      policies.size === 0
        ? []
        : await tx.policyParticipant.findMany({
            where: {
              quotationId: { in: [...policies.keys()] },
              deletedAt: null,
            },
            include: {
              insuranceCompany: { select: { name: true } },
              outgoingPayments: { where: { deletedAt: null } },
            },
          });

    for (const [quotationId, policyNumber] of policies) {
      const ofPolicy = participants.filter(
        (participant) => participant.quotationId === quotationId,
      );
      if (ofPolicy.length === 0) {
        problems.push(`policy ${policyNumber} has no placement participants`);
        continue;
      }

      const noPayment: string[] = [];
      const notFullyPaid: string[] = [];
      for (const participant of ofPolicy) {
        // A participant has at most one non-deleted outgoing payment.
        const payment = participant.outgoingPayments[0];
        if (!payment) noPayment.push(participant.insuranceCompany.name);
        else if (payment.status !== 'FULLY_PAID') {
          notFullyPaid.push(participant.insuranceCompany.name);
        }
      }
      if (noPayment.length > 0) {
        problems.push(
          `no outgoing payment for ${noPayment.join(', ')} (policy ${policyNumber})`,
        );
      }
      if (notFullyPaid.length > 0) {
        problems.push(
          `outgoing payment not fully paid for ${notFullyPaid.join(', ')} (policy ${policyNumber})`,
        );
      }
    }

    const { missing } = buildShipmentChecklist(
      documents.map((doc) => doc.documentType),
    );
    if (missing.length > 0) {
      problems.push(`missing required documents: ${missing.join(', ')}`);
    }

    return {
      problems,
      invoiceNumbers: invoices.map((invoice) => invoice.invoiceNumber),
    };
  }

  private async loadDetail(client: Client, id: string) {
    const shipment = await client.shipment.findFirst({
      where: { id, deletedAt: null },
      include: detailInclude,
    });
    if (!shipment) return null;

    const invoices: InvoiceSummary[] = shipment.invoices.map(
      (link) => link.invoice,
    );
    const first = invoices[0];
    const { checklist, missing } = buildShipmentChecklist(
      shipment.documents.map((doc) => doc.documentType),
    );

    return {
      ...shipment,
      invoices,
      invoice: first
        ? {
            id: first.id,
            invoiceNumber: first.invoiceNumber,
            status: first.status,
          }
        : null,
      checklist,
      isDocumentComplete: missing.length === 0,
    };
  }

  /** Every id must name an existing invoice; returned in the order given. */
  private async findInvoices(invoiceIds: string[]) {
    const found = await this.prisma.invoice.findMany({
      where: { id: { in: invoiceIds }, deletedAt: null },
      select: { id: true, invoiceNumber: true },
    });
    const byId = new Map(found.map((invoice) => [invoice.id, invoice]));
    const missing = invoiceIds.filter((invoiceId) => !byId.has(invoiceId));
    if (missing.length > 0) {
      throw new BadRequestException(
        `Invoices not found: ${missing.join(', ')}`,
      );
    }
    return invoiceIds.map((invoiceId) => byId.get(invoiceId)!);
  }

  /**
   * Touches the shipment only while it is not COMPLETED. The row lock it takes
   * makes a concurrent completion wait for this transaction.
   */
  private async lockEditable(tx: Client, id: string, message: string) {
    const { count } = await tx.shipment.updateMany({
      where: { id, deletedAt: null, status: { not: 'COMPLETED' } },
      data: { updatedAt: new Date() },
    });
    if (count === 0) throw new BadRequestException(message);
  }

  private describeInvoices(invoices: { invoiceNumber: string }[]) {
    const label = invoices.length === 1 ? 'invoice' : 'invoices';
    return `${label} ${invoices.map((i) => i.invoiceNumber).join(', ')}`;
  }

  private async findShipment(id: string) {
    const shipment = await this.prisma.shipment.findFirst({
      where: { id, deletedAt: null },
      select: { id: true, status: true },
    });
    if (!shipment) throw new NotFoundException('Shipment not found');
    return shipment;
  }

  private log(
    tx: Client,
    action: 'CREATE' | 'UPDATE' | 'DELETE',
    referenceId: string,
    actor: Actor,
    description: string,
  ) {
    return tx.log.create({
      data: {
        action,
        referenceId,
        referenceType: 'SHIPMENT',
        userId: actor.id,
        description: `${actor.fullname} ${description}`,
      },
    });
  }
}
