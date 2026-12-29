-- Transcrição de voz pode ser maior que 500 caracteres; limite de 250 segue só no DTO/TTS.
ALTER TABLE "donations" ALTER COLUMN "message" SET DATA TYPE TEXT;

-- Configuração de gravação de voz: ligada por padrão, duração máxima 5–60s.
ALTER TABLE "donation_settings"
  ADD COLUMN "voice_recording_enabled" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "max_voice_duration" INTEGER NOT NULL DEFAULT 60;
