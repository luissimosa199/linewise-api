import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Param,
  Patch,
  Post,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import {
  SchemasService,
  type CreateCustomSchemaInput,
  type UpdateCustomSchemaInput,
} from './schemas.service';

@UseGuards(JwtAuthGuard)
@Controller('schemas')
export class SchemasController {
  constructor(private readonly schemas: SchemasService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  list(@Request() req, @Query('scope_type') scopeType?: string) {
    return this.schemas.list(req.user.username, scopeType);
  }

  @Get(':id')
  @Header('Cache-Control', 'private, no-store')
  get(@Request() req, @Param('id') id: string) {
    return this.schemas.getById(id, req.user.username);
  }

  @Post()
  create(@Request() req, @Body() body: CreateCustomSchemaInput) {
    return this.schemas.create(req.user.username, body);
  }

  @Patch(':id')
  update(
    @Request() req,
    @Param('id') id: string,
    @Body() body: UpdateCustomSchemaInput,
  ) {
    return this.schemas.update(id, req.user.username, body);
  }

  @Delete(':id')
  remove(@Request() req, @Param('id') id: string) {
    return this.schemas.remove(id, req.user.username);
  }

  @Post(':id/validate')
  validate(
    @Request() req,
    @Param('id') id: string,
    @Body() body: { payload?: unknown } | Record<string, unknown>,
  ) {
    const payload =
      body && typeof body === 'object' && 'payload' in body
        ? (body as { payload: unknown }).payload
        : body;
    return this.schemas.validatePayload(id, req.user.username, payload);
  }
}
