import { Module } from '@nestjs/common';
import { IncomingPaymentsController } from './incoming-payments.controller';
import { IncomingPaymentsService } from './incoming-payments.service';
import { OutgoingPaymentsController } from './outgoing-payments.controller';
import { OutgoingPaymentsService } from './outgoing-payments.service';
import { PaymentApprovalsController } from './payment-approvals.controller';
import { PaymentApprovalsService } from './payment-approvals.service';

@Module({
  controllers: [
    IncomingPaymentsController,
    OutgoingPaymentsController,
    PaymentApprovalsController,
  ],
  providers: [
    IncomingPaymentsService,
    OutgoingPaymentsService,
    PaymentApprovalsService,
  ],
})
export class PaymentsModule {}
