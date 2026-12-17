import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { RequirePermission } from '../common/decorators/permission.decorator';
import { AuthGuard } from '../common/guards/auth.guard';
import { PermissionGuard } from '../common/guards/permission.guard';
import { DUE_KINDS } from './due-payments.query';
import { FinanceService } from './finance.service';
import {
  DUE_STATUSES,
  REPORT_GROUPS,
  duePaymentsQuerySchema,
  paymentReportQuerySchema,
} from './finance.validation';

@ApiTags('Finance')
@Controller('finance')
@UseGuards(AuthGuard, PermissionGuard)
@ApiBearerAuth()
export class FinanceController {
  constructor(private readonly financeService: FinanceService) {}

  @Get('due-payments')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('payment', 'read')
  @ApiOperation({
    summary:
      'Open payments with a due date: from the insured, to insurers and general vouchers',
  })
  @ApiQuery({ name: 'from', required: false, example: '2026-12-01' })
  @ApiQuery({ name: 'to', required: false, example: '2026-12-31' })
  @ApiQuery({ name: 'status', required: false, enum: DUE_STATUSES })
  @ApiQuery({ name: 'kind', required: false, enum: DUE_KINDS })
  @ApiQuery({ name: 'currency', required: false, example: 'IDR' })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  duePayments(@Query() query: Record<string, string>) {
    return this.financeService.duePayments(duePaymentsQuerySchema.parse(query));
  }

  @Get('reports/payments')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('payment', 'read')
  @ApiOperation({
    summary:
      'Incoming, outgoing and general payments per week or month (Asia/Jakarta)',
  })
  @ApiQuery({ name: 'from', required: true, example: '2026-12-01' })
  @ApiQuery({ name: 'to', required: true, example: '2026-12-31' })
  @ApiQuery({ name: 'groupBy', required: false, enum: REPORT_GROUPS })
  paymentReport(@Query() query: Record<string, string>) {
    return this.financeService.paymentReport(
      paymentReportQuerySchema.parse(query),
    );
  }

  @Get('verification-queue')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('payment', 'read')
  @ApiOperation({
    summary:
      'Payments to verify, pending approval requests and vouchers waiting for approval',
  })
  verificationQueue() {
    return this.financeService.verificationQueue();
  }
}
