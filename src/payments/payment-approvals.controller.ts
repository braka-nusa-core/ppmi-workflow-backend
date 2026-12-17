import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { RequirePermission } from '../common/decorators/permission.decorator';
import { AuthGuard } from '../common/guards/auth.guard';
import { PermissionGuard } from '../common/guards/permission.guard';
import { ZodValidationPipe } from '../common/pipes/zod.pipe';
import { PaymentApprovalsService } from './payment-approvals.service';
import {
  ApproveRequestDto,
  RejectRequestDto,
  approveRequestSchema,
  listPaymentApprovalsQuerySchema,
  rejectRequestSchema,
} from './payments.validation';

@ApiTags('Payment Approvals')
@Controller('payment-approvals')
@UseGuards(AuthGuard, PermissionGuard)
@ApiBearerAuth()
export class PaymentApprovalsController {
  constructor(private readonly service: PaymentApprovalsService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @RequirePermission('payment', 'read')
  @ApiOperation({
    summary:
      'Refund and delete requests of recorded payments, newest first (filter by status and action)',
  })
  list(@Query() query: Record<string, string>) {
    return this.service.list(listPaymentApprovalsQuerySchema.parse(query));
  }

  @Get(':id')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('payment', 'read')
  @ApiOperation({ summary: 'Detail of a payment approval request' })
  get(@Param('id') id: string) {
    return this.service.get(id);
  }

  @Post(':id/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('payment', 'approve')
  @ApiOperation({
    summary: 'Approve the request and carry out the refund or deletion',
  })
  approve(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(approveRequestSchema)) body: ApproveRequestDto,
    @Req() req: Request,
  ) {
    return this.service.approve(id, body, this.actor(req));
  }

  @Post(':id/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('payment', 'approve')
  @ApiOperation({ summary: 'Reject the request; nothing changes' })
  reject(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(rejectRequestSchema)) body: RejectRequestDto,
    @Req() req: Request,
  ) {
    return this.service.reject(id, body, this.actor(req));
  }

  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('payment', 'update')
  @ApiOperation({ summary: 'Withdraw your own pending request' })
  cancel(@Param('id') id: string, @Req() req: Request) {
    return this.service.cancel(id, this.actor(req));
  }

  private actor(req: Request) {
    return {
      id: req.credentials.sub,
      fullname: req.credentials.fullname,
      role: req.credentials.role,
    };
  }
}
