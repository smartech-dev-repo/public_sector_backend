import { Body, Controller, Get, HttpCode, OnModuleInit, Param, ParseUUIDPipe, Post, Query, Req, UseGuards, UseInterceptors } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PermissionsGuard } from '../auth/permissions.guard';
import { RequirePermissions } from '../auth/permissions.decorator';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { AuditInterceptor } from '../audit/audit.interceptor';
import { ClientLoginPinService } from './client-login-pin.service';
import {
  ChangeClientLoginPinDto,
  DisableClientLoginPinDto,
  ListClientLoginPinsQueryDto,
  SearchIppisClientsQueryDto,
  SetUpClientLoginPinDto,
} from './dto/login-pin.dto';

/** Back office: client login PIN override (Configuration → Client PIN login). */
@Controller('admin/client-login-pins')
@UseGuards(JwtAuthGuard, PermissionsGuard)
@UseInterceptors(AuditInterceptor)
export class AdminClientLoginPinController implements OnModuleInit {
  constructor(private readonly service: ClientLoginPinService) {}

  onModuleInit() {
    this.service.registerApprovalHandlers();
  }

  @Get()
  @RequirePermissions('client-pins:read')
  list(@Query() query: ListClientLoginPinsQueryDto, @Req() req: { user: JwtPayload }) {
    return this.service.list(req.user, { status: query.status, q: query.q }, { page: query.page, limit: query.limit });
  }

  @Get('ippis-search')
  @RequirePermissions('client-pins:read')
  search(@Query() query: SearchIppisClientsQueryDto, @Req() req: { user: JwtPayload }) {
    return this.service.searchIppisClients(req.user, query.q, { page: query.page, limit: query.limit });
  }

  /** Sent for approval: on approval, onboarding is skipped and the PIN switched on. */
  @Post()
  @HttpCode(200)
  @RequirePermissions('client-pins:manage')
  setUp(@Body() dto: SetUpClientLoginPinDto, @Req() req: { user: JwtPayload }) {
    return this.service.requestSetup(req.user, dto.ippisRecordId, dto.pin);
  }

  @Post(':clientId/change-pin')
  @HttpCode(200)
  @RequirePermissions('client-pins:manage')
  changePin(@Param('clientId', ParseUUIDPipe) clientId: string, @Body() dto: ChangeClientLoginPinDto, @Req() req: { user: JwtPayload }) {
    return this.service.requestChange(req.user, clientId, dto.pin);
  }

  @Post(':clientId/enable')
  @HttpCode(200)
  @RequirePermissions('client-pins:manage')
  enable(@Param('clientId', ParseUUIDPipe) clientId: string, @Req() req: { user: JwtPayload }) {
    return this.service.requestEnable(req.user, clientId);
  }

  /** Immediate, no approval: it only takes access away. */
  @Post(':clientId/disable')
  @HttpCode(200)
  @RequirePermissions('client-pins:manage')
  disable(@Param('clientId', ParseUUIDPipe) clientId: string, @Body() dto: DisableClientLoginPinDto, @Req() req: { user: JwtPayload }) {
    return this.service.disable(req.user, clientId, dto.reason);
  }
}
