import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  Header,
  Headers,
  NotFoundException,
  Param,
  Post,
  Query,
  Request,
  StreamableFile,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { UpdateTicketDto } from '../tickets/dto/update-ticket.dto';
import type { ResolveDuplicateAction } from './dedup-guard.service';
import { ReceiptUploadsService } from './receipt-uploads.service';

const uploadLimit = 15 * 1024 * 1024;
const maxPreviewPage = 50;
// Accepts both client-generated UUID v4 and deterministic UUID v5 (e.g. inbound email uploads).
export const receiptId =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[45][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

@UseGuards(JwtAuthGuard)
@Controller('receipt-uploads')
export class ReceiptUploadsController {
  constructor(private readonly receipts: ReceiptUploadsService) {}

  @Post()
  @UseInterceptors(
    FileInterceptor('photo', { limits: { fileSize: uploadLimit } }),
  )
  async upload(
    @Request() req,
    @Headers('idempotency-key') id: string | undefined,
    @UploadedFile() file: { buffer: Buffer } | undefined,
    @Query('force') force?: string,
  ) {
    if (!id || !receiptId.test(id)) {
      throw new BadRequestException('A valid upload ID is required.');
    }
    if (!file?.buffer?.length) {
      throw new BadRequestException('A receipt photo is required.');
    }

    const job = await this.receipts.upload(
      id.toLowerCase(),
      file.buffer,
      req.user.username,
      force === 'true' ? { force: true } : undefined,
    );
    if (!job) {
      throw new ConflictException(
        'This upload ID already belongs to another photo.',
      );
    }
    return job;
  }

  @Get()
  @Header('Cache-Control', 'private, no-store')
  inbox(@Request() req) {
    return this.receipts.inbox(req.user.username);
  }

  @Get(':id/original')
  @Header('Cache-Control', 'private, no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  async original(@Request() req, @Param('id') id: string) {
    const photo =
      receiptId.test(id) &&
      (await this.receipts.original(id.toLowerCase(), req.user.username));
    if (!photo) throw new NotFoundException('Receipt photo not found.');
    return new StreamableFile(photo.bytes, {
      type: photo.type,
      length: photo.bytes.length,
      ...(photo.type === 'application/pdf'
        ? {
            disposition: `inline; filename="receipt-${id.slice(0, 8)}.pdf"`,
          }
        : {}),
    });
  }

  @Get(':id')
  async status(@Request() req, @Param('id') id: string) {
    const job =
      receiptId.test(id) &&
      (await this.receipts.status(id.toLowerCase(), req.user.username));
    if (!job) {
      throw new NotFoundException('Receipt upload not found.');
    }
    return job;
  }

  @Get(':id/preview')
  @Header('Cache-Control', 'private, no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  async preview(
    @Request() req,
    @Param('id') id: string,
    @Query('page') rawPage?: string,
  ) {
    let page = 1;
    if (rawPage !== undefined && rawPage !== '') {
      if (!/^\d+$/.test(rawPage)) {
        throw new NotFoundException('Receipt preview not found.');
      }
      page = Number(rawPage);
      if (!Number.isSafeInteger(page) || page < 1 || page > maxPreviewPage) {
        throw new NotFoundException('Receipt preview not found.');
      }
    }
    const preview =
      receiptId.test(id) &&
      (await this.receipts.preview(id.toLowerCase(), req.user.username, page));
    if (!preview) throw new NotFoundException('Receipt preview not found.');
    return new StreamableFile(preview.bytes, {
      type: preview.type,
      length: preview.bytes.length,
    });
  }

  @Post(':id/save')
  async save(
    @Request() req,
    @Param('id') id: string,
    @Body() body?: UpdateTicketDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    if (!receiptId.test(id)) {
      throw new NotFoundException('Receipt upload not found.');
    }
    return this.receipts.saveToTickets(
      id.toLowerCase(),
      req.user.username,
      body,
      idempotencyKey,
    );
  }

  @Post(':id/resolve-duplicate')
  async resolveDuplicate(
    @Request() req,
    @Param('id') id: string,
    @Body() body?: { action?: ResolveDuplicateAction },
  ) {
    if (!receiptId.test(id)) {
      throw new NotFoundException('Receipt upload not found.');
    }
    const action = body?.action;
    if (
      action !== 'keep_both' &&
      action !== 'discard' &&
      action !== 'replace'
    ) {
      throw new BadRequestException(
        'Action must be "keep_both", "discard", or "replace".',
      );
    }
    return this.receipts.resolveDuplicate(
      id.toLowerCase(),
      req.user.username,
      action,
    );
  }

  @Delete(':id')
  async remove(@Request() req, @Param('id') id: string) {
    if (!receiptId.test(id)) {
      throw new NotFoundException('Receipt upload not found.');
    }
    return this.receipts.remove(id.toLowerCase(), req.user.username);
  }
}
