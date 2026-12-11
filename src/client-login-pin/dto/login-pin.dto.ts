import { IsIn, IsOptional, IsString, IsUUID, Length, Matches, MinLength } from 'class-validator';
import { Transform } from 'class-transformer';
import { PaginationDto } from '../../common/pagination/pagination.dto';
import { LOGIN_PIN_PATTERN } from '../login-pin.util';

const PIN_MESSAGE = 'The PIN must be exactly 6 digits';
const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class SetUpClientLoginPinDto {
  @IsUUID()
  ippisRecordId: string;

  @IsString()
  @Matches(LOGIN_PIN_PATTERN, { message: PIN_MESSAGE })
  pin: string;
}

export class ChangeClientLoginPinDto {
  @IsString()
  @Matches(LOGIN_PIN_PATTERN, { message: PIN_MESSAGE })
  pin: string;
}

export class DisableClientLoginPinDto {
  @Transform(trim)
  @IsString()
  @Length(3, 500)
  reason: string;
}

export class SearchIppisClientsQueryDto extends PaginationDto {
  @Transform(trim)
  @IsString()
  @MinLength(2, { message: 'Type at least 2 characters to search' })
  q: string;
}

export class ListClientLoginPinsQueryDto extends PaginationDto {
  @IsOptional()
  @IsIn(['enabled', 'disabled'])
  status?: 'enabled' | 'disabled';

  @IsOptional()
  @Transform(trim)
  @IsString()
  q?: string;
}
