import { IsString, Matches } from 'class-validator';
import { IsNigerianPhone } from '../../../common/is-nigerian-phone.decorator';
import { LOGIN_PIN_PATTERN } from '../../../client-login-pin/login-pin.util';

export class PinLoginDto {
  @IsNigerianPhone()
  phone: string;

  @IsString()
  @Matches(LOGIN_PIN_PATTERN, { message: 'The PIN must be exactly 6 digits' })
  pin: string;
}
