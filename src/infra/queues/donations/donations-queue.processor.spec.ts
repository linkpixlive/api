import { Decimal } from '@prisma/client/runtime/client';
import { TransactionStatus } from 'src/common/interfaces/transaction-status.type';
import { GatewayContract } from 'src/infra/gateway/contract/gateway.contract';
import { SpeechContract } from 'src/infra/speech/contract/speech.contract';
import { StorageContract } from 'src/infra/storage/contract/storage.contract';
import { DonationsQueueProcessor } from './donations-queue.processor';

describe('DonationsQueueProcessor', () => {
  let donationsRepository: Record<string, jest.Mock>;
  let gateway: Record<string, jest.Mock>;
  let usersRepository: Record<string, jest.Mock>;
  let storage: Record<string, jest.Mock>;
  let speech: Record<string, jest.Mock>;
  let overlayService: Record<string, jest.Mock>;
  let voiceService: Record<string, jest.Mock>;
  let dashboardGateway: Record<string, jest.Mock>;
  let configService: Record<string, jest.Mock>;
  let processor: DonationsQueueProcessor;

  beforeEach(() => {
    donationsRepository = {
      findById: jest.fn(),
      processDonation: jest.fn(),
    };
    gateway = { getPixStatus: jest.fn() };
    usersRepository = { findByIdWithConfig: jest.fn() };
    storage = { upload: jest.fn() };
    speech = { generateTTS: jest.fn() };
    overlayService = { handleNewDonation: jest.fn() };
    voiceService = { findById: jest.fn() };
    dashboardGateway = { emitDonationCreated: jest.fn() };
    configService = { get: jest.fn() };

    processor = new DonationsQueueProcessor(
      donationsRepository as never,
      gateway as unknown as GatewayContract,
      usersRepository as never,
      storage as unknown as StorageContract,
      speech as unknown as SpeechContract,
      overlayService as never,
      voiceService as never,
      dashboardGateway as never,
      configService as never,
      { getJobCounts: jest.fn() } as never,
    );

    gateway.getPixStatus.mockResolvedValue({
      status: TransactionStatus.PAID,
    });
    usersRepository.findByIdWithConfig.mockResolvedValue({
      id: 'user-1',
      username: 'streamer',
      donationSettings: { id: 'settings-1' },
      widgets: [],
    });
  });

  const donation = (overrides: Record<string, unknown> = {}) => ({
    id: 'don-1',
    userId: 'user-1',
    name: 'Ana',
    message: 'oi galera',
    messageType: 'text',
    voiceId: null,
    voiceUrl: null,
    amount: new Decimal(10),
    status: 'pending',
    transactionId: 'tx-1',
    approvedAt: null,
    ...overrides,
  });

  const processed = (row: Record<string, unknown>) => ({
    ...row,
    status: 'paid',
    approvedAt: new Date('2026-12-28T12:05:00.000Z'),
  });

  it('pula TTS e preserva o áudio gravado', async () => {
    const row = donation({
      messageType: 'audio',
      voiceUrl: 'tts/streamer-don-1.wav',
    });
    donationsRepository.findById.mockResolvedValue(row);
    donationsRepository.processDonation.mockResolvedValue(processed(row));

    await processor.process({ data: { donation_id: 'don-1' } } as never);

    expect(speech.generateTTS).not.toHaveBeenCalled();
    expect(storage.upload).not.toHaveBeenCalled();
    expect(donationsRepository.processDonation).toHaveBeenCalledWith({
      donationId: 'don-1',
      voiceUri: 'tts/streamer-don-1.wav',
    });
    expect(dashboardGateway.emitDonationCreated).toHaveBeenCalled();
  });

  it('mantém o fluxo de TTS para doação de texto', async () => {
    const row = donation();
    donationsRepository.findById.mockResolvedValue(row);
    speech.generateTTS.mockResolvedValue(Buffer.from('audio'));
    storage.upload.mockResolvedValue(undefined);
    donationsRepository.processDonation.mockResolvedValue(processed(row));

    await processor.process({ data: { donation_id: 'don-1' } } as never);

    expect(speech.generateTTS).toHaveBeenCalledWith({
      message: 'Ana mandou R$10: oi galera',
      voice: undefined,
      provider: undefined,
    });
    expect(storage.upload).toHaveBeenCalledWith(
      Buffer.from('audio'),
      'tts/streamer-don-1.wav',
      'audio/wav',
    );
    expect(donationsRepository.processDonation).toHaveBeenCalledWith({
      donationId: 'don-1',
      voiceUri: 'tts/streamer-don-1.wav',
    });
  });
});
