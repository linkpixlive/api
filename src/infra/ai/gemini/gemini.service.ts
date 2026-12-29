import { GoogleGenAI, Type } from '@google/genai';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AiContract,
  AiModerationInput,
  ModerationVerdict,
} from '../contract/ai.contract';
import {
  MODERATION_CATEGORIES,
  MODERATION_SYSTEM_INSTRUCTION,
  MODERATION_TIMEOUT_MS,
  buildModerationPrompt,
  parseModerationVerdict,
} from '../moderation/moderation-policy';

const TRANSCRIPTION_TIMEOUT_MS = 20_000;
const TRANSCRIPTION_SYSTEM_INSTRUCTION = `Você transcreve mensagens de voz de doações de uma live em português brasileiro.
Transcreva literalmente o que foi falado, sem resumir, traduzir, corrigir ou censurar.
Mantenha palavrões e ofensas exatamente como ditos; a moderação é feita depois.
Não adicione comentários, rótulos ou pontuação que não exista na fala.
Se não houver fala inteligível, responda vazio.`;

@Injectable()
export class GeminiService implements AiContract {
  private readonly logger = new Logger(GeminiService.name);
  private gemini: GoogleGenAI;

  constructor(private readonly configService: ConfigService) {
    this.gemini = new GoogleGenAI({
      apiKey: this.configService.get('GEMINI_KEY'),
    });
  }

  async moderate(input: AiModerationInput): Promise<ModerationVerdict> {
    const name = input.name?.trim() ?? '';
    const message = input.message?.trim() ?? '';

    if (!name && !message) {
      return { blocked: false, categories: [] };
    }

    try {
      const response = await this.gemini.models.generateContent({
        model: 'gemini-3.6-flash',
        contents: [
          {
            role: 'user',
            parts: [{ text: buildModerationPrompt(input) }],
          },
        ],
        config: {
          systemInstruction: MODERATION_SYSTEM_INSTRUCTION,
          temperature: 0,
          abortSignal: AbortSignal.timeout(MODERATION_TIMEOUT_MS),
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              blocked: { type: Type.BOOLEAN },
              categories: {
                type: Type.ARRAY,
                items: {
                  type: Type.STRING,
                  enum: [...MODERATION_CATEGORIES],
                },
              },
            },
            required: ['blocked', 'categories'],
          },
        },
      });

      return parseModerationVerdict(
        response.candidates?.[0]?.content?.parts?.[0]?.text,
      );
    } catch (error) {
      this.logger.warn(
        `Moderação IA indisponível (fail-open): ${error instanceof Error ? error.name : 'erro desconhecido'}`,
      );
      return { blocked: false, categories: [] };
    }
  }

  async transcribeAudio(
    audio: Buffer,
    mimeType: string,
  ): Promise<string | null> {
    if (!audio.length) return null;

    try {
      const response = await this.gemini.models.generateContent({
        model: 'gemini-3.6-flash',
        contents: [
          {
            role: 'user',
            parts: [
              {
                inlineData: {
                  mimeType,
                  data: audio.toString('base64'),
                },
              },
              {
                text: 'Transcreva fielmente esta mensagem de voz.',
              },
            ],
          },
        ],
        config: {
          systemInstruction: TRANSCRIPTION_SYSTEM_INSTRUCTION,
          temperature: 0,
          abortSignal: AbortSignal.timeout(TRANSCRIPTION_TIMEOUT_MS),
        },
      });

      const transcript = (response.candidates?.[0]?.content?.parts ?? [])
        .map((part) => part.text ?? '')
        .join('')
        .trim();

      return transcript || null;
    } catch (error) {
      this.logger.warn(
        `Transcrição IA indisponível: ${error instanceof Error ? error.name : 'erro desconhecido'}`,
      );
      return null;
    }
  }
}
