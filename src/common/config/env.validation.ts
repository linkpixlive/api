import { BadRequestException } from '@nestjs/common';
import { plainToInstance, Type } from 'class-transformer';
import {
  IsBase64,
  IsEnum,
  IsHexadecimal,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUrl,
  IsUUID,
  Length,
  Max,
  Min,
  MinLength,
  validateSync,
} from 'class-validator';

export enum Environment {
  Development = 'development',
  Production = 'production',
  Test = 'test',
}

export class EnvironmentVariables {
  @IsEnum(Environment)
  NODE_ENV: Environment;

  @IsString()
  @IsNotEmpty()
  DATABASE_URL: string;

  @IsHexadecimal()
  @Length(64, 64, {
    message:
      'ENCRYPTION_KEY must be exactly 64 hexadecimal characters (256-bit)',
  })
  @IsNotEmpty()
  ENCRYPTION_KEY: string;

  @IsString()
  @IsNotEmpty()
  @MinLength(32, {
    message: 'JWT_SECRET must be at least 32 characters long',
  })
  JWT_SECRET: string;

  @IsOptional()
  @IsString()
  CORS_ORIGIN?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(10)
  TRUST_PROXY_HOPS?: number;

  @IsString()
  @IsNotEmpty()
  RESEND_API_KEY: string;

  @IsString()
  @IsNotEmpty()
  GEMINI_KEY: string;

  // REDIS
  @IsString()
  @IsNotEmpty()
  REDIS_URL: string;

  // STORAGE
  @IsString()
  @IsNotEmpty()
  R2_ACCESS_KEY: string;

  @IsString()
  @IsNotEmpty()
  R2_SECRET_KEY: string;

  @IsUrl({ protocols: ['http', 'https'], require_tld: false })
  @IsNotEmpty()
  R2_ENDPOINT_URL: string;

  @IsString()
  @IsNotEmpty()
  R2_BUCKET_NAME: string;

  @IsUrl({ protocols: ['http', 'https'], require_tld: false })
  @IsNotEmpty()
  BUCKET_URL: string;

  @IsOptional()
  @IsIn(['debug', 'info', 'warn', 'error'])
  LOG_LEVEL?: string;

  // GATEWAY
  @IsUrl({ protocols: ['http', 'https'], require_tld: false })
  @IsNotEmpty()
  EFI_API_URL: string;

  @IsString()
  @IsNotEmpty()
  EFI_CLIENT_ID: string;

  @IsString()
  @IsNotEmpty()
  EFI_CLIENT_SECRET: string;

  @IsString()
  @IsNotEmpty()
  EFI_PIX_KEY: string;

  @IsString()
  @IsNotEmpty()
  @IsBase64()
  EFI_CERTIFICATE_BASE64: string;

  @IsString()
  @IsNotEmpty()
  EFI_WEBHOOK_SECRET: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  PIX_REDIRECT_DESTINATION?: string;

  // BUSINESS RULES
  @IsNumber()
  @Min(0)
  @Max(100)
  @Type(() => Number)
  WITHDRAWAL_FEE_PERCENTAGE: number;

  @IsNumber()
  @Min(1)
  @Type(() => Number)
  MIN_WITHDRAWAL_AMOUNT: number;

  @IsInt()
  @Min(1)
  @Type(() => Number)
  MAX_PIX_KEYS_PER_USER: number;

  @IsInt()
  @Min(60)
  @Type(() => Number)
  PIX_EXPIRATION_SECONDS: number;

  @IsString()
  @IsNotEmpty()
  JWT_EXPIRES_IN_DAYS: string;

  @IsString()
  @IsNotEmpty()
  EMAIL_FROM_ADDRESS: string;

  @IsString()
  @IsNotEmpty()
  GRADIUM_API_KEY: string;

  @IsOptional()
  @IsUUID('4', { message: 'DEFAULT_VOICE_ID deve ser um UUID válido' })
  DEFAULT_VOICE_ID?: string;
}

export function validate(config: Record<string, unknown>) {
  const validatedConfig = plainToInstance(EnvironmentVariables, config, {
    enableImplicitConversion: true,
  });

  const errors = validateSync(validatedConfig, {
    skipMissingProperties: false,
  });

  if (errors.length > 0) {
    throw new BadRequestException(
      `Environment validation failed:\n${errors
        .map((e) => Object.values(e.constraints || {}).join(', '))
        .join('\n')}`,
    );
  }

  return validatedConfig;
}
