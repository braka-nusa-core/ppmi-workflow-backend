import { Module } from '@nestjs/common';
import { InvoiceDocumentsController } from './invoice-documents.controller';
import { InvoiceDocumentsService } from './invoice-documents.service';
import { InvoiceInstallmentsController } from './invoice-installments.controller';
import { InvoiceInstallmentsService } from './invoice-installments.service';
import { InvoiceNumberSettingsController } from './invoice-number-settings.controller';
import { InvoiceNumbersService } from './invoice-numbers.service';
import { InvoicesController } from './invoices.controller';
import { InvoicesService } from './invoices.service';

@Module({
  controllers: [
    InvoicesController,
    InvoiceDocumentsController,
    InvoiceNumberSettingsController,
    InvoiceInstallmentsController,
  ],
  providers: [
    InvoicesService,
    InvoiceNumbersService,
    InvoiceDocumentsService,
    InvoiceInstallmentsService,
  ],
  exports: [InvoicesService],
})
export class InvoicesModule {}
