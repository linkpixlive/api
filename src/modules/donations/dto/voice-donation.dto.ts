import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  MAX_DONATION_AMOUNT,
  MIN_DONATION_AMOUNT,
} from 'src/common/constants/donation.constants';
import { IsMoney } from 'src/common/decorators/is-money.decorator';
import { SanitizeHTML } from 'src/common/decorators/sanitize.decorator';

export class VoiceDonationDto {
  @ApiPropertyOptional({ example: 'John Doe', maxLength: 100 })
  @IsOptional()
  @IsString({ message: 'O nome deve ser uma string' })
  @MaxLength(100, { message: 'O nome deve ter no máximo 100 caracteres' })
  @SanitizeHTML()
  name?: string;

  @ApiProperty({
    example: 10,
    minimum: MIN_DONATION_AMOUNT,
    maximum: MAX_DONATION_AMOUNT,
    description: 'Valor em reais (string no multipart)',
  })
  @Transform(({ value }) => (value === '' ? NaN : Number(value)))
  @Type(() => Number)
  @IsNumber({}, { message: 'O valor deve ser um número' })
  @IsMoney({ message: 'O valor deve ter no máximo 2 casas decimais' })
  @Min(MIN_DONATION_AMOUNT, { message: 'O valor mínimo é 1' })
  @Max(MAX_DONATION_AMOUNT, {
    message: `O valor máximo é ${MAX_DONATION_AMOUNT}`,
  })
  amount: number;

  @ApiProperty({ example: 'streamer_username' })
  @IsString({ message: 'O nome de usuário deve ser uma string' })
  @IsNotEmpty({ message: 'O nome de usuário não pode estar vazio' })
  username: string;

  @ApiProperty({
    type: 'string',
    format: 'binary',
    description: 'Áudio WAV mono 16 kHz 16 bits (máx. 2 MiB)',
  })
  @IsOptional()
  audio?: string;
}
