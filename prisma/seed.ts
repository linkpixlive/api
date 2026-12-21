import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { R2Service } from '../src/infra/storage/R2/r2.service';

const ASSET_DIR = join(__dirname, '..', 'assets', 'vozes');
const PROVIDER = 'gradium';

const VOICES = [
  { name: 'Caetano', voiceId: 'l9cl5cv67nU7byN6' },
  { name: 'Clarissa', voiceId: '4joZGrgWRErQ77c5' },
  { name: 'Bonoro', voiceId: 'SN3EvmKsk73OpY9s' },
  { name: 'Lula', voiceId: 'Miqt9OBedm0QwjFg' },
  { name: 'Madagascar', voiceId: 'BaXRoEkEeM6CxuEx' },
  { name: 'Nascimento', voiceId: 'rWOoHmVH7i5kiGrV' },
  { name: 'Sponja', voiceId: 'dVRialJa7Z49zEM1' },
  { name: 'Taxa', voiceId: '1vjGaG4i5IHeynNO' },
] as const;

const REQUIRED_ENV = [
  'DATABASE_URL',
  'R2_ENDPOINT_URL',
  'R2_ACCESS_KEY',
  'R2_SECRET_KEY',
  'R2_BUCKET_NAME',
  'BUCKET_URL',
] as const;

const voiceSlug = (name: string) =>
  name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

async function uploadAsset(
  storage: R2Service,
  file: string,
  key: string,
  contentType: string,
  transform?: (buffer: Buffer) => Promise<Buffer>,
): Promise<string> {
  const original = await readFile(join(ASSET_DIR, file));
  const buffer = transform ? await transform(original) : original;
  await storage.upload(buffer, key, contentType);
  return key;
}

async function main() {
  if (existsSync('.env')) {
    process.loadEnvFile('.env');
  }

  const missing = REQUIRED_ENV.filter((key) => !process.env[key]);
  if (missing.length > 0) {
    console.error(`Seed failed: env ausente (.env): ${missing.join(', ')}`);
    process.exit(1);
  }

  if (!existsSync(ASSET_DIR)) {
    console.error(
      `Seed failed: pasta de assets não encontrada em "${ASSET_DIR}".`,
    );
    process.exit(1);
  }

  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
  });
  const storage = new R2Service(new ConfigService());

  try {
    for (const voice of VOICES) {
      const slug = voiceSlug(voice.name);

      const photoUri = await uploadAsset(
        storage,
        `${slug}.jpg`,
        `voices/photos/${slug}.webp`,
        'image/webp',
        (buffer) => sharp(buffer).webp().toBuffer(),
      );
      const sampleUrl = await uploadAsset(
        storage,
        `${slug}.wav`,
        `voices/audio/${slug}.wav`,
        'audio/wav',
      );

      const existing = await prisma.voice.findFirst({
        where: { voiceId: voice.voiceId },
      });

      if (existing) {
        await prisma.voice.update({
          where: { id: existing.id },
          data: { name: voice.name, provider: PROVIDER, photoUri, sampleUrl },
        });
      } else {
        await prisma.voice.create({
          data: {
            name: voice.name,
            provider: PROVIDER,
            voiceId: voice.voiceId,
            photoUri,
            sampleUrl,
          },
        });
      }

      console.log(
        `  Voice: ${voice.name.padEnd(12)} ${existing ? 'atualizada' : 'criada'}`,
      );
    }

    const total = await prisma.voice.count();
    console.log(
      `Seed completed: ${VOICES.length} vozes, ${total} no catálogo.`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error('Seed failed:', error);
  process.exit(1);
});
