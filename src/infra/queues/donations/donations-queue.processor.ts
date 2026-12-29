import {
  InjectQueue,
  OnWorkerEvent,
  Processor,
  WorkerHost,
} from '@nestjs/bullmq';
import {
  BadRequestException,
  Logger,
  OnApplicationBootstrap,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Donation, User } from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/client';
import { Job, Queue } from 'bullmq';
import { TransactionStatus } from 'src/common/interfaces/transaction-status.type';
import {
  getAudioExtension,
  getAudioMimeType,
} from 'src/common/utils/audio-extension.util';
import { DonationsRepository } from 'src/infra/db/repositories/donations.repositories';
import { UsersRepository } from 'src/infra/db/repositories/users.repositories';
import { GatewayContract } from 'src/infra/gateway/contract/gateway.contract';
import { SpeechContract } from 'src/infra/speech/contract/speech.contract';
import { StorageContract } from 'src/infra/storage/contract/storage.contract';
import { DashboardGateway } from 'src/infra/websocket/dashboard.gateway';
import { DonationHistoryEntity } from 'src/modules/donations/entities/donation-history.entity';
import { VoiceEntity } from 'src/modules/voices/entities/voice.entity';
import { VoicesService } from 'src/modules/voices/voices.service';
import { OverlayWidgetSettingsDto } from 'src/modules/widgets/dto/overlay-settings.dto';
import { OverlayService } from 'src/modules/widgets/overlay.service';
import { sleepOnIdle } from '../sleep-on-idle';

@Processor('donations-queue')
export class DonationsQueueProcessor
  extends WorkerHost
  implements OnApplicationBootstrap
{
  private readonly logger = new Logger(DonationsQueueProcessor.name);

  constructor(
    private readonly donationsRepository: DonationsRepository,
    private readonly gateway: GatewayContract,
    private readonly usersRepository: UsersRepository,
    private readonly storage: StorageContract,
    private readonly speech: SpeechContract,
    private readonly overlayService: OverlayService,
    private readonly voiceService: VoicesService,
    private readonly dashboardGateway: DashboardGateway,
    private readonly configService: ConfigService,
    @InjectQueue('donations-queue') private donationsQueue: Queue,
  ) {
    super();
  }

  @OnWorkerEvent('error')
  logError(err: Error) {
    this.logger.error(`donations-queue worker: ${err.message}`);
  }

  onApplicationBootstrap() {
    sleepOnIdle(this.worker, () =>
      this.donationsQueue.getJobCounts('wait', 'delayed'),
    );
  }

  async process(job: Job<{ donation_id: string }>): Promise<void> {
    const { donation_id } = job.data;

    try {
      const donation = await this.getDonation(donation_id);
      if (!donation) return;

      await this.verifyPaymentStatus(donation.transactionId, donation.amount);

      const { user, overlay, overlaySettings } = await this.getUserWithConfig(
        donation.userId,
      );

      const isRecordedAudio =
        donation.messageType === 'audio' && Boolean(donation.voiceUrl);
      const voiceUri = isRecordedAudio
        ? donation.voiceUrl
        : await this.generateAndUploadAudio({
            donation,
            user,
            message: donation.message ?? '',
            speakNameAmount: overlaySettings?.speakNameAmount ?? true,
            defaultVoiceId: overlaySettings?.defaultNarrator ?? null,
          });

      const updatedDonation = await this.donationsRepository.processDonation({
        donationId: donation.id,
        voiceUri,
      });

      const historyEntity = DonationHistoryEntity.fromDonation(updatedDonation);
      this.dashboardGateway.emitDonationCreated(
        updatedDonation.userId,
        historyEntity,
      );

      if (overlay) {
        await this.overlayService.handleNewDonation(
          overlay,
          updatedDonation.id,
        );
      }
    } catch (error) {
      this.logger.error(
        `Falha ao processar doação ${donation_id} (job ${job.id ?? 'desconhecido'}, tentativa ${job.attemptsMade + 1}): ${error instanceof Error ? error.message : String(error)}`,
        error instanceof Error ? error.stack : undefined,
      );
      throw error;
    }
  }

  private async verifyPaymentStatus(
    transactionId: string,
    expectedAmount: Decimal,
  ) {
    const result = await this.gateway.getPixStatus(transactionId);

    if (result.status !== TransactionStatus.PAID) {
      throw new BadRequestException('Transação não paga');
    }

    if (
      result.paidAmount !== undefined &&
      !result.paidAmount.equals(expectedAmount)
    ) {
      throw new BadRequestException(
        `Valor pago (R$${String(result.paidAmount)}) difere do valor da doação (R$${String(expectedAmount)})`,
      );
    }
  }

  private async generateAndUploadAudio({
    donation,
    user,
    message,
    speakNameAmount,
    defaultVoiceId,
  }: {
    donation: Donation;
    user: User;
    message: string;
    speakNameAmount: boolean;
    defaultVoiceId?: string | null;
  }): Promise<string | null> {
    const nameAmountPrefix = speakNameAmount
      ? `${donation.name.trim() || 'Anonimo'} mandou R$${String(donation.amount)}: `
      : '';

    const fullMessage = `${nameAmountPrefix}${message}`.trim();

    if (!fullMessage) {
      this.logger.debug(
        `Doação ${donation.id} sem texto para TTS; creditando sem áudio`,
      );
      return null;
    }

    let voice: VoiceEntity | null = null;
    try {
      voice = donation.voiceId
        ? await this.voiceService.findById(donation.voiceId)
        : null;
    } catch (error) {
      this.logger.warn(
        `Voz ${String(donation.voiceId)} indisponível para doação ${donation.id}; usando voz padrão. ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (!voice && defaultVoiceId) {
      try {
        voice = await this.voiceService.findById(defaultVoiceId);
      } catch (error) {
        this.logger.warn(
          `Voz padrão ${defaultVoiceId} do overlay indisponível para doação ${donation.id}; tentando voz padrão do sistema. ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (!voice) {
      const systemVoiceId = this.configService.get<string>('DEFAULT_VOICE_ID');
      if (systemVoiceId) {
        try {
          voice = await this.voiceService.findById(systemVoiceId);
        } catch (error) {
          this.logger.warn(
            `Voz padrão do sistema ${systemVoiceId} indisponível para doação ${donation.id}; usando voz padrão do provedor. ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }

    try {
      const ttsBuffer = await this.speech.generateTTS({
        message: fullMessage,
        voice: voice?.voiceId,
        provider: voice?.provider,
      });

      const ttsKey = `tts/${user.username}-${donation.id}.${getAudioExtension(voice?.provider)}`;

      await this.storage.upload(
        ttsBuffer,
        ttsKey,
        getAudioMimeType(voice?.provider),
      );
      return ttsKey;
    } catch (error) {
      this.logger.warn(
        `TTS indisponível para doação ${donation.id} (provider ${voice?.provider ?? 'gradium'}); creditando sem áudio. ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  private async getDonation(id: string) {
    const donation = await this.donationsRepository.findById(id);

    if (!donation) {
      throw new BadRequestException('Doação não encontrada');
    }

    if (donation.status !== 'pending' && donation.status !== 'expired') {
      this.logger.debug(
        `Doação ${id} já processada (status ${donation.status}); ignorando`,
      );
      return null;
    }

    return donation;
  }

  private async getUserWithConfig(userId: string) {
    const userWithConfig =
      await this.usersRepository.findByIdWithConfig(userId);

    if (!userWithConfig) {
      throw new BadRequestException('Usuário não encontrado');
    }

    const { donationSettings, widgets } = userWithConfig;

    if (!donationSettings) {
      throw new BadRequestException('Configurações de doação não encontradas');
    }

    const overlay = widgets[0] ?? null;

    return {
      user: userWithConfig,
      overlay,
      overlaySettings: overlay
        ? (overlay.settings as unknown as OverlayWidgetSettingsDto)
        : null,
    };
  }
}
