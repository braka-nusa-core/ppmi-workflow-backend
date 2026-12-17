import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { Request } from 'express';
import { RequirePermission } from '../common/decorators/permission.decorator';
import { AuthGuard } from '../common/guards/auth.guard';
import { PermissionGuard } from '../common/guards/permission.guard';
import { ZodValidationPipe } from '../common/pipes/zod.pipe';
import { Actor, VouchersService } from './vouchers.service';
import {
  CreateVoucherDto,
  MarkVoucherPaidDto,
  RejectVoucherDto,
  UpdateVoucherDto,
  createVoucherSchema,
  listVouchersQuerySchema,
  markVoucherPaidSchema,
  rejectVoucherSchema,
  updateVoucherSchema,
} from './vouchers.validation';

@ApiTags('Vouchers')
@Controller('vouchers')
@UseGuards(AuthGuard, PermissionGuard)
@ApiBearerAuth()
export class VouchersController {
  constructor(private readonly service: VouchersService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @RequirePermission('voucher', 'read')
  @ApiOperation({
    summary:
      'List vouchers (filter by type, status, currency, q, dates, invoice, outgoing payment)',
  })
  list(@Query() query: Record<string, string>) {
    return this.service.list(listVouchersQuerySchema.parse(query));
  }

  @Get(':id')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('voucher', 'read')
  @ApiOperation({ summary: 'Voucher with linked invoice/payment summaries' })
  @ApiParam({ name: 'id', type: String })
  get(@Param('id') id: string) {
    return this.service.get(id);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('voucher', 'create')
  @ApiOperation({ summary: 'Create a DRAFT payment voucher' })
  create(
    @Body(new ZodValidationPipe(createVoucherSchema)) body: CreateVoucherDto,
    @Req() req: Request,
  ) {
    return this.service.create(body, this.actor(req));
  }

  @Patch(':id')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('voucher', 'update')
  @ApiOperation({ summary: 'Update a voucher (DRAFT or REJECTED)' })
  @ApiParam({ name: 'id', type: String })
  update(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(updateVoucherSchema)) body: UpdateVoucherDto,
    @Req() req: Request,
  ) {
    return this.service.update(id, body, this.actor(req));
  }

  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('voucher', 'delete')
  @ApiOperation({ summary: 'Soft delete a voucher (DRAFT or REJECTED)' })
  @ApiParam({ name: 'id', type: String })
  delete(@Param('id') id: string, @Req() req: Request) {
    return this.service.delete(id, this.actor(req));
  }

  @Post(':id/submit')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('voucher', 'update')
  @ApiOperation({ summary: 'Submit for approval: WAITING_APPROVAL' })
  @ApiParam({ name: 'id', type: String })
  submit(@Param('id') id: string, @Req() req: Request) {
    return this.service.submit(id, this.actor(req));
  }

  @Post(':id/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('voucher', 'approve')
  @ApiOperation({
    summary: 'Head of Finance approves (not the maker, unless SUPERADMIN)',
  })
  @ApiParam({ name: 'id', type: String })
  approve(@Param('id') id: string, @Req() req: Request) {
    return this.service.approve(id, this.actor(req));
  }

  @Post(':id/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('voucher', 'approve')
  @ApiOperation({ summary: 'Head of Finance rejects (notes required)' })
  @ApiParam({ name: 'id', type: String })
  reject(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(rejectVoucherSchema)) body: RejectVoucherDto,
    @Req() req: Request,
  ) {
    return this.service.reject(id, body, this.actor(req));
  }

  @Post(':id/mark-paid')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('voucher', 'update')
  @ApiOperation({
    summary: 'Record the payment date of an APPROVED GENERAL voucher',
  })
  @ApiParam({ name: 'id', type: String })
  markPaid(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(markVoucherPaidSchema))
    body: MarkVoucherPaidDto,
    @Req() req: Request,
  ) {
    return this.service.markPaid(id, body, this.actor(req));
  }

  private actor(req: Request): Actor {
    return {
      id: req.credentials.sub,
      fullname: req.credentials.fullname,
      role: req.credentials.role,
    };
  }
}
