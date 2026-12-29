import { ApiProperty } from '@nestjs/swagger';
import { Exclude, Expose, Type } from 'class-transformer';
import type { SessionListResult } from '../../auth/auth.service';
import { AccountSessionEntity } from './account-session.entity';

@Exclude()
export class AccountSessionsEntity {
  @ApiProperty({ type: [AccountSessionEntity] })
  @Expose()
  @Type(() => AccountSessionEntity)
  sessions: AccountSessionEntity[];

  @ApiProperty({ example: false })
  @Expose()
  canRevokeOthers: boolean;

  @ApiProperty({
    example: '2026-12-29T17:32:00.000Z',
    nullable: true,
    description:
      'Horário em que a sessão atual completa 24 horas; null quando já pode revogar outras sessões.',
  })
  @Expose()
  revokeAvailableAt: string | null;

  constructor(partial: Partial<AccountSessionsEntity>) {
    Object.assign(this, partial);
  }

  static fromResult(result: SessionListResult): AccountSessionsEntity {
    return new AccountSessionsEntity({
      sessions: result.sessions.map(
        (session) => new AccountSessionEntity(session),
      ),
      canRevokeOthers: result.canRevokeOthers,
      revokeAvailableAt: result.revokeAvailableAt,
    });
  }
}
