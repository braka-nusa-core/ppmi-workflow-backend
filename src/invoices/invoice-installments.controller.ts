import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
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
import { InvoiceInstallmentsService } from './invoice-installments.service';
import {
  GenerateInstallmentsDto,
  ReplaceInstallmentsDto,
  generateInstallmentsSchema,
  replaceInstallmentsSchema,
} from './invoices.validation';

@ApiTags('Invoices')
@Controller('invoices/:id/installments')
@UseGuards(AuthGuard, PermissionGuard)
@ApiBearerAuth()
export class InvoiceInstallmentsController {
  constructor(private readonly service: InvoiceInstallmentsService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @RequirePermission('invoice', 'read')
  @ApiOperation({
    summary: 'Installment schedule of an invoice with what is paid and overdue',
  })
  @ApiParam({ name: 'id', type: String })
  get(@Param('id') id: string) {
    return this.service.get(id);
  }

  @Put()
  @HttpCode(HttpStatus.OK)
  @RequirePermission('invoice', 'update')
  @ApiOperation({
    summary:
      'Replace the installment schedule (1-4 rows, total must equal the balance due)',
  })
  @ApiParam({ name: 'id', type: String })
  replace(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(replaceInstallmentsSchema))
    body: ReplaceInstallmentsDto,
    @Req() req: Request,
  ) {
    return this.service.replace(id, body, this.actor(req));
  }

  @Post('generate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('invoice', 'update')
  @ApiOperation({
    summary:
      'Replace the schedule with equal monthly installments from the policy start',
  })
  @ApiParam({ name: 'id', type: String })
  generate(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(generateInstallmentsSchema))
    body: GenerateInstallmentsDto,
    @Req() req: Request,
  ) {
    return this.service.generate(id, body, this.actor(req));
  }

  @Delete()
  @HttpCode(HttpStatus.OK)
  @RequirePermission('invoice', 'update')
  @ApiOperation({ summary: 'Soft delete the installment schedule' })
  @ApiParam({ name: 'id', type: String })
  remove(@Param('id') id: string, @Req() req: Request) {
    return this.service.remove(id, this.actor(req));
  }

  private actor(req: Request) {
    return { id: req.credentials.sub, fullname: req.credentials.fullname };
  }
}
