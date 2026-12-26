import {
  Controller,
  Delete,
  HttpCode,
  HttpStatus,
  MaxFileSizeValidator,
  Param,
  ParseFilePipe,
  Post,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { Request } from 'express';
import { RequirePermission } from '../common/decorators/permission.decorator';
import { AuthGuard } from '../common/guards/auth.guard';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FileSignatureValidator } from '../common/pipes/file-signature.validator';
import { VoucherDocumentsService } from './voucher-documents.service';

const MAX_FILE_SIZE = 52_428_800;
const ALLOWED_FILE_TYPES = /^(application\/pdf|image\/.+)$/;

@ApiTags('Voucher Documents')
@Controller('vouchers/:voucherId/documents')
@UseGuards(AuthGuard, PermissionGuard)
@ApiBearerAuth()
@ApiParam({ name: 'voucherId', type: String })
export class VoucherDocumentsController {
  constructor(private readonly documentsService: VoucherDocumentsService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('voucher', 'update')
  @UseInterceptors(FileInterceptor('file'))
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: { file: { type: 'string', format: 'binary' } },
    },
  })
  @ApiOperation({
    summary: 'Attach a PDF or image to a voucher (any status)',
  })
  create(
    @Param('voucherId') voucherId: string,
    @UploadedFile(
      new ParseFilePipe({
        validators: [
          new MaxFileSizeValidator({ maxSize: MAX_FILE_SIZE }),
          new FileSignatureValidator({ fileType: ALLOWED_FILE_TYPES }),
        ],
      }),
    )
    file: Express.Multer.File,
    @Req() req: Request,
  ) {
    return this.documentsService.create(voucherId, file, this.actor(req));
  }

  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('voucher', 'update')
  @ApiOperation({
    summary: 'Remove a voucher attachment (DRAFT or REJECTED only)',
  })
  @ApiParam({ name: 'id', type: String })
  delete(
    @Param('voucherId') voucherId: string,
    @Param('id') id: string,
    @Req() req: Request,
  ) {
    return this.documentsService.delete(voucherId, id, this.actor(req));
  }

  private actor(req: Request) {
    return { id: req.credentials.sub, fullname: req.credentials.fullname };
  }
}
