import { Module } from '@nestjs/common';
import { VoucherDocumentsController } from './voucher-documents.controller';
import { VoucherDocumentsService } from './voucher-documents.service';
import { VouchersController } from './vouchers.controller';
import { VouchersService } from './vouchers.service';

@Module({
  controllers: [VouchersController, VoucherDocumentsController],
  providers: [VouchersService, VoucherDocumentsService],
})
export class VouchersModule {}
