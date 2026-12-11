import { Module } from '@nestjs/common';
import { ApprovalsModule } from '../approvals/approvals.module';
import { AuditModule } from '../audit/audit.module';
import { SessionModule } from '../session/session.module';
import { AdminClientLoginPinController } from './admin-client-login-pin.controller';
import { ClientLoginPinService } from './client-login-pin.service';

@Module({
  imports: [ApprovalsModule, AuditModule, SessionModule],
  controllers: [AdminClientLoginPinController],
  providers: [ClientLoginPinService],
})
export class ClientLoginPinModule {}
