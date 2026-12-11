import { Body, Controller, HttpCode, Post, Req, UseInterceptors } from '@nestjs/common';
import { AuditContextInterceptor } from '../../audit/audit-context.interceptor';
import { Throttle } from '@nestjs/throttler';
import { Request } from 'express';
import { ClientAuthService } from './client-auth.service';
import { RequestOtpDto } from './dto/request-otp.dto';
import { VerifyOtpDto } from './dto/verify-otp.dto';
import { PinLoginDto } from './dto/pin-login.dto';
import { getRequestMetadata, getSignInMetadata } from '../../common/request-metadata.util';

@Controller('auth/client')
@UseInterceptors(AuditContextInterceptor)
export class ClientAuthController {
  constructor(private readonly clientAuthService: ClientAuthService) {}

  @Throttle({ default: { limit: 5, ttl: 900000 } })
  @Post('otp/request')
  @HttpCode(200)
  async requestOtp(@Body() dto: RequestOtpDto) {
    const { mockCode, emailSent, loginMethod } = await this.clientAuthService.requestOtp(dto.phone, dto.email);
    // loginMethod PIN: no code was sent; the app asks for the PIN and calls pin/login.
    return { sent: loginMethod === 'OTP', emailSent, loginMethod, ...(mockCode ? { mockCode } : {}) };
  }

  @Throttle({ default: { limit: 5, ttl: 900000 } })
  @Post('otp/verify')
  @HttpCode(200)
  verifyOtp(@Body() dto: VerifyOtpDto, @Req() req: Request) {
    return this.clientAuthService.verifyOtp(dto.phone, dto.code, getSignInMetadata(req));
  }

  @Throttle({ default: { limit: 5, ttl: 900000 } })
  @Post('pin/login')
  @HttpCode(200)
  loginWithPin(@Body() dto: PinLoginDto, @Req() req: Request) {
    return this.clientAuthService.loginWithPin(dto.phone, dto.pin, getSignInMetadata(req));
  }
}
