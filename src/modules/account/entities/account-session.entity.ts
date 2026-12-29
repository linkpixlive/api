import { ApiProperty } from '@nestjs/swagger';
import { Exclude, Expose } from 'class-transformer';

@Exclude()
export class AccountSessionEntity {
  @ApiProperty({
    example: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
    format: 'uuid',
  })
  @Expose()
  id: string;

  @ApiProperty({ example: 'Chrome no Windows', nullable: true })
  @Expose()
  device: string | null;

  @ApiProperty({ example: '203.0.113.10', nullable: true })
  @Expose()
  ip: string | null;

  @ApiProperty({ example: 'Sao Paulo, SP, Brasil', nullable: true })
  @Expose()
  location: string | null;

  @ApiProperty({
    example: '2026-12-28T17:32:00.000Z',
    nullable: true,
    description:
      'Data/hora do login; null em sessões criadas antes do registro de metadados.',
  })
  @Expose()
  createdAt: string | null;

  @ApiProperty({ example: true })
  @Expose()
  isCurrent: boolean;

  constructor(partial: Partial<AccountSessionEntity>) {
    Object.assign(this, partial);
  }
}
