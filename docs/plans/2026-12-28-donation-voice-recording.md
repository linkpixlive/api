# Plano — Doação com voz gravada (transcrição + overlay)

Data: 2026-12-28 · Status: aprovado

## Contexto

Hoje toda doação nasce com `messageType = 'text'`, `message` digitada (até 250 chars) e o TTS é gerado no processor da fila após o pagamento. A página pública não oferece gravação de voz e `DonationSettings.minAudioAmount` existe, mas não é usado.

A feature adiciona uma alternativa ao TTS: o doador grava até 60s de voz, o backend transcreve via Gemini, modera antes de gerar o Pix, salva o áudio no mesmo bucket/diretório do TTS e o overlay toca o áudio gravado. TTS continua inalterado no fluxo normal.

## Decisões fechadas

- **Áudio**: WAV 16 kHz, mono, 16 bits gerado no navegador (frontend). Validado no backend por header/duração. Tamanho máximo 2 MiB (60s = 1.920.000 bytes + header).
- **Bucket**: mesma chave `tts/<username>-<donationId>.wav`, coluna `voiceUrl` (chave, não URL). Sem distinção de TTS.
- **Transcrição**: via Gemini (`AiContract.transcribeAudio`), reutilizando `GEMINI_KEY`, SDK e `GeminiService`. Timeout curto; falha ou texto vazio → `null`.
- **Fallback**: sem transcrição, doação é aceita com `message = "Mensagem de voz"` no overlay/histórico; moderação avalia apenas o nome.
- **Ordem antes do Pix**: validar áudio/valor/config → transcrever → moderar nome + transcrição → upload R2 → gerar Pix → criar doação. Bloqueio de moderação/validação não cria Pix nem sobe áudio.
- **Doação de voz**: nasce com `messageType = 'audio'`, `voiceId = null`, `voiceUrl` já preenchido, `message` = transcrição completa (ou fallback) e `id` pré-gerado para compor a chave do R2.
- **Processor**: se `messageType === 'audio' && voiceUrl`, pula TTS e preserva `voiceUrl`; caso contrário fluxo TTS atual (prefixo “nome mandou R$” e `speakNameAmount` continuam só no TTS).
- **Configurações (Regras)**: `DonationSettings.voiceRecordingEnabled` (default `true`) e `maxVoiceDuration` (5–60s, default 60). Desligada, backend rejeita e a página pública esconde o modo.
- **Valor mínimo**: TTS usa `minTextAmount`; voz gravada usa `minAudioAmount`.
- **Banco**: `Donation.message` vira `TEXT`; `maxLength` de 250 continua valendo só para TTS. Transcrição completa é salva; overlay corta visualmente em 2 linhas, histórico mostra completa + player.
- **Privacidade**: `GET /donations/donation/:id` só devolve `message` para doações `paid`/`displayed` (transcrição não aparece antes de pagar).
- **Sem limpeza manual**: áudios não pagos ficam no R2 até o lifecycle de 30 dias; áudio pago expira junto com o TTS.

## Implementação

1. **Schema/migration** (`prisma/schema.prisma`, `prisma/migrations/20261228000000_donation_voice_recording/migration.sql`): `message TEXT`; `voice_recording_enabled BOOLEAN NOT NULL DEFAULT true`; `max_voice_duration INTEGER NOT NULL DEFAULT 60`.
2. **Settings**: `UpdateDonationSettingsDto` (+ `voiceRecordingEnabled` boolean, + `maxVoiceDuration` int 5–60), `DonationSettingsEntity`, `UpdateDonationSettingsParams`, `PublicUserEntity` e `DonationsService.getUser`.
3. **WAV** (`src/common/utils/wav.util.ts`): `parseVoiceWav` valida RIFF/WAVE, PCM, mono, 16 kHz, 16 bits e extrai duração; rejeita truncado/formatos errados.
4. **IA**: `AiContract.transcribeAudio(audio: Buffer, mimeType: string): Promise<string | null>`; `GeminiService` envia `inlineData` + instrução de transcrição literal em pt-BR, sem resumir/censurar; timeout e falha retornam `null` com `warn`.
5. **Endpoint** `POST /donations/donation/voice` (público, throttle igual ao `POST /donation`, `FileInterceptor('audio')` com limite de bytes, `@ApiConsumes('multipart/form-data')`):
   - `VoiceDonationDto`: `name?`, `amount` (string multipart → número), `username`.
   - `DonationsService.voiceDonation()`: validações, transcrição, moderação, upload, Pix e criação; erros via `BadRequestException`/`ServiceUnavailableException`.
   - `DonationsRepository.create` aceita `id?`; `DonationEntity` continua no mesmo formato de resposta.
6. **Processor** (`donations-queue.processor.ts`): atalho para áudio gravado; `processDonation` não sobrescreve `voiceUrl` com `null` (defesa extra).
7. **Privacidade**: `getDonation` retorna `message: null` enquanto status não for `paid`/`displayed`.
8. **Testes**: `wav.util.spec.ts`; `donations.service.spec.ts` (config desligada, WAV inválido/longo, fallback de transcrição, bloqueio de moderação sem upload/Pix, criação com `messageType audio`/fallback, `minAudioAmount`, `getDonation` pendente sem mensagem); ajustes em `donations.repositories.spec.ts`; `donations-queue.processor.spec.ts` (pula TTS e preserva `voiceUrl`; TTS normal continua).
9. **Docs**: `docs/data.md` (modelos/campos), `docs/realtime.md` (pipeline + transcrição), `docs/architecture.md` (contract de IA).

## Riscos / premissas a validar na execução

- Suporte/qualidade do Gemini para WAV inline (16 kHz mono PCM) e latência da transcrição antes do Pix (frontend usa timeout maior que os 15s padrão).
- Lifecycle de 30 dias do R2 precisa cobrir objetos `tts/` não pagos e pagos igualmente.
- Upload antes do Pix pode deixar objeto órfão se o gateway falhar (aceito; lifecycle limpa).

## Verificação

- Backend: `pnpm db:generate`, `pnpm test`, `pnpm build`, `pnpm lint:ci`.
- Sem banco/Redis locais, a migration é aplicada só em CI/produção; validar SQL manualmente.
