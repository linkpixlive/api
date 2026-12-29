import {
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { DonationStatus } from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/client';
import { AiContract } from 'src/infra/ai/contract/ai.contract';
import { GatewayContract } from 'src/infra/gateway/contract/gateway.contract';
import { StorageContract } from 'src/infra/storage/contract/storage.contract';
import { DonationsService } from './donations.service';

function buildWav(seconds = 1): Buffer {
  const sampleRate = 16_000;
  const dataSize = sampleRate * 2 * seconds;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataSize, 40);
  return buffer;
}

describe('DonationsService — voz gravada', () => {
  let usersRepository: Record<string, jest.Mock>;
  let donationsRepository: Record<string, jest.Mock>;
  let gateway: Record<string, jest.Mock>;
  let donationsQueue: Record<string, jest.Mock>;
  let onlineTracker: Record<string, jest.Mock>;
  let voicesRepository: Record<string, jest.Mock>;
  let ai: Record<string, jest.Mock>;
  let storage: Record<string, jest.Mock>;
  let service: DonationsService;

  beforeEach(() => {
    usersRepository = { findByUsernameWithConfig: jest.fn() };
    donationsRepository = { create: jest.fn(), findByIdWithUser: jest.fn() };
    gateway = { generatePix: jest.fn() };
    donationsQueue = { sendDonation: jest.fn() };
    onlineTracker = { isFresh: jest.fn() };
    voicesRepository = { findById: jest.fn() };
    ai = {
      moderate: jest.fn().mockResolvedValue({ blocked: false, categories: [] }),
      transcribeAudio: jest.fn(),
    };
    storage = {
      upload: jest.fn().mockResolvedValue(undefined),
      getObject: jest.fn(),
      exists: jest.fn(),
      deleteObject: jest.fn(),
    };

    service = new DonationsService(
      usersRepository as never,
      donationsRepository as never,
      gateway as unknown as GatewayContract,
      donationsQueue as never,
      onlineTracker as never,
      voicesRepository as never,
      ai as unknown as AiContract,
      storage as unknown as StorageContract,
    );

    donationsRepository.create.mockImplementation((data) =>
      Promise.resolve({
        ...data,
        status: 'pending',
        createdAt: new Date('2026-12-28T12:00:00.000Z'),
        approvedAt: null,
      }),
    );
  });

  const settings = (overrides: Record<string, unknown> = {}) => ({
    id: 'settings-1',
    userId: 'user-1',
    maxLength: 250,
    minAudioAmount: new Decimal(5),
    minTextAmount: new Decimal(1),
    voiceRecordingEnabled: true,
    maxVoiceDuration: 60,
    aiModeration: false,
    filterProfanity: false,
    filterSpam: false,
    filterHateSpeech: false,
    customRules: '',
    updatedAt: new Date('2026-12-28T12:00:00.000Z'),
    ...overrides,
  });

  const user = (settingsOverrides: Record<string, unknown> = {}) => ({
    id: 'user-1',
    name: 'Streamer',
    username: 'streamer',
    email: 'streamer@example.com',
    password: 'hash',
    profileImageUrl: null,
    cpf: null,
    cpfHash: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    active: true,
    verifiedEmail: true,
    verified: true,
    usernameChangedAt: null,
    roles: ['streamer'],
    totpSecret: null,
    totpEnabled: false,
    withdrawalFeePercentage: null,
    widgets: [],
    donationSettings: settings(settingsOverrides),
  });

  const pixTransaction = () => ({
    pix: '000201pix',
    transactionId: 'tx-1',
    expiredAt: new Date('2026-12-28T12:30:00.000Z'),
  });

  const dto = (overrides: Record<string, unknown> = {}) => ({
    name: 'Ana',
    amount: 10,
    username: 'streamer',
    ...overrides,
  });

  beforeEach(() => {
    usersRepository.findByUsernameWithConfig.mockResolvedValue(user());
    gateway.generatePix.mockResolvedValue(pixTransaction());
  });

  it('cria doação de voz com transcrição, áudio no bucket e Pix', async () => {
    ai.transcribeAudio.mockResolvedValue('  oi galera  ');
    const wav = buildWav();

    await service.voiceDonation(
      dto({ name: ' Ana ' }),
      { buffer: wav, mimetype: 'audio/wav' },
      '127.0.0.1',
    );

    expect(ai.transcribeAudio).toHaveBeenCalledWith(wav, 'audio/wav');
    expect(storage.upload).toHaveBeenCalledWith(
      wav,
      expect.stringMatching(/^tts\/streamer-[0-9a-f-]+\.wav$/),
      'audio/wav',
    );
    const createArg = donationsRepository.create.mock.calls[0][0];
    expect(createArg).toMatchObject({
      name: 'Ana',
      message: 'oi galera',
      messageType: 'audio',
      voiceId: null,
      voiceUrl: `tts/streamer-${createArg.id}.wav`,
      ip: '127.0.0.1',
      transactionId: 'tx-1',
    });
    expect(gateway.generatePix).toHaveBeenCalledWith({
      amount: new Decimal(10),
    });
  });

  it('aceita doação sem transcrição usando fallback e modera só o nome', async () => {
    usersRepository.findByUsernameWithConfig.mockResolvedValue(
      user({ aiModeration: true, filterProfanity: true }),
    );
    ai.transcribeAudio.mockResolvedValue(null);

    await service.voiceDonation(
      dto(),
      { buffer: buildWav(), mimetype: 'audio/wav' },
      '127.0.0.1',
    );

    expect(ai.moderate).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Ana', message: '' }),
    );
    expect(donationsRepository.create.mock.calls[0][0]).toMatchObject({
      message: 'Mensagem de voz',
      messageType: 'audio',
    });
  });

  it('bloqueia por moderação sem subir áudio nem gerar Pix', async () => {
    usersRepository.findByUsernameWithConfig.mockResolvedValue(
      user({ aiModeration: true, filterProfanity: true }),
    );
    ai.transcribeAudio.mockResolvedValue('palavrão');
    ai.moderate.mockResolvedValue({
      blocked: true,
      categories: ['profanity'],
    });

    await expect(
      service.voiceDonation(
        dto(),
        { buffer: buildWav(), mimetype: 'audio/wav' },
        '127.0.0.1',
      ),
    ).rejects.toThrow(BadRequestException);

    expect(storage.upload).not.toHaveBeenCalled();
    expect(gateway.generatePix).not.toHaveBeenCalled();
    expect(donationsRepository.create).not.toHaveBeenCalled();
  });

  it('rejeita quando gravação de voz está desligada', async () => {
    usersRepository.findByUsernameWithConfig.mockResolvedValue(
      user({ voiceRecordingEnabled: false }),
    );

    await expect(
      service.voiceDonation(
        dto(),
        { buffer: buildWav(), mimetype: 'audio/wav' },
        '127.0.0.1',
      ),
    ).rejects.toThrow(BadRequestException);

    expect(ai.transcribeAudio).not.toHaveBeenCalled();
    expect(storage.upload).not.toHaveBeenCalled();
  });

  it('rejeita áudio inválido', async () => {
    await expect(
      service.voiceDonation(
        dto(),
        { buffer: Buffer.from('nao-e-wav'), mimetype: 'audio/wav' },
        '127.0.0.1',
      ),
    ).rejects.toThrow(BadRequestException);

    expect(ai.transcribeAudio).not.toHaveBeenCalled();
  });

  it('rejeita áudio acima da duração máxima configurada', async () => {
    usersRepository.findByUsernameWithConfig.mockResolvedValue(
      user({ maxVoiceDuration: 5 }),
    );

    await expect(
      service.voiceDonation(
        dto(),
        { buffer: buildWav(6), mimetype: 'audio/wav' },
        '127.0.0.1',
      ),
    ).rejects.toThrow(/no máximo 5 segundos/);

    expect(storage.upload).not.toHaveBeenCalled();
  });

  it('rejeita valor abaixo do minAudioAmount', async () => {
    await expect(
      service.voiceDonation(
        dto({ amount: 4.99 }),
        { buffer: buildWav(), mimetype: 'audio/wav' },
        '127.0.0.1',
      ),
    ).rejects.toThrow(BadRequestException);

    expect(ai.transcribeAudio).not.toHaveBeenCalled();
    expect(gateway.generatePix).not.toHaveBeenCalled();
  });

  it('retorna 503 quando o upload do áudio falha', async () => {
    ai.transcribeAudio.mockResolvedValue('oi');
    storage.upload.mockRejectedValue(new Error('R2 fora do ar'));

    await expect(
      service.voiceDonation(
        dto(),
        { buffer: buildWav(), mimetype: 'audio/wav' },
        '127.0.0.1',
      ),
    ).rejects.toThrow(ServiceUnavailableException);

    expect(gateway.generatePix).not.toHaveBeenCalled();
    expect(donationsRepository.create).not.toHaveBeenCalled();
  });

  it('getUser expõe configuração de voz', async () => {
    const result = await service.getUser('streamer');

    expect(result).toMatchObject({
      voiceRecordingEnabled: true,
      maxVoiceDuration: 60,
      minAudioAmount: 5,
    });
  });

  it('getDonation só revela a mensagem depois de paga', async () => {
    const row = (status: DonationStatus) => ({
      id: 'don-1',
      status,
      expiredAt: null,
      message: 'mensagem transcrita',
      amount: new Decimal(10),
      name: 'Ana',
      voice: null,
      createdAt: new Date('2026-12-28T12:00:00.000Z'),
      user: { username: 'streamer', name: 'Streamer' },
    });

    donationsRepository.findByIdWithUser.mockResolvedValue(
      row(DonationStatus.pending),
    );
    expect((await service.getDonation('don-1')).message).toBeNull();

    donationsRepository.findByIdWithUser.mockResolvedValue(
      row(DonationStatus.paid),
    );
    expect((await service.getDonation('don-1')).message).toBe(
      'mensagem transcrita',
    );
  });
});
