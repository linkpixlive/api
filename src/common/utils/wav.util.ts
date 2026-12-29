const WAV_HEADER_SIZE = 12;
const CHUNK_HEADER_SIZE = 8;
const REQUIRED_SAMPLE_RATE = 16_000;
const REQUIRED_CHANNELS = 1;
const REQUIRED_BITS_PER_SAMPLE = 16;

export interface ParsedVoiceWav {
  durationSeconds: number;
}

function invalid(reason: string): never {
  throw new Error(`WAV inválido: ${reason}`);
}

/**
 * Valida um WAV PCM mono 16 kHz 16 bits e retorna a duração em segundos.
 * Rejeita formatos diferentes e arquivos truncados.
 */
export function parseVoiceWav(buffer: Buffer): ParsedVoiceWav {
  if (buffer.length < WAV_HEADER_SIZE) invalid('cabeçalho ausente');
  if (
    buffer.toString('ascii', 0, 4) !== 'RIFF' ||
    buffer.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    invalid('formato não é RIFF/WAVE');
  }

  let fmt:
    | {
        audioFormat: number;
        channels: number;
        sampleRate: number;
        blockAlign: number;
        bitsPerSample: number;
      }
    | undefined;
  let dataOffset = -1;
  let dataSize = 0;

  let offset = WAV_HEADER_SIZE;
  while (offset + CHUNK_HEADER_SIZE <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const bodyOffset = offset + CHUNK_HEADER_SIZE;

    if (id === 'fmt ') {
      if (size < 16 || bodyOffset + size > buffer.length) {
        invalid('chunk fmt truncado');
      }
      fmt = {
        audioFormat: buffer.readUInt16LE(bodyOffset),
        channels: buffer.readUInt16LE(bodyOffset + 2),
        sampleRate: buffer.readUInt32LE(bodyOffset + 4),
        blockAlign: buffer.readUInt16LE(bodyOffset + 12),
        bitsPerSample: buffer.readUInt16LE(bodyOffset + 14),
      };
    } else if (id === 'data') {
      if (bodyOffset + size > buffer.length) invalid('dados truncados');
      dataOffset = bodyOffset;
      dataSize = size;
    }

    // Chunks ímpares têm 1 byte de padding no padrão RIFF.
    offset = bodyOffset + size + (size % 2);
  }

  if (!fmt) invalid('chunk fmt ausente');
  if (dataOffset < 0) invalid('chunk data ausente');

  if (fmt.audioFormat !== 1) invalid('somente PCM é suportado');
  if (fmt.channels !== REQUIRED_CHANNELS) invalid('somente mono é suportado');
  if (fmt.sampleRate !== REQUIRED_SAMPLE_RATE) {
    invalid(`taxa de amostragem deve ser ${REQUIRED_SAMPLE_RATE} Hz`);
  }
  if (fmt.bitsPerSample !== REQUIRED_BITS_PER_SAMPLE) {
    invalid(`deve ter ${REQUIRED_BITS_PER_SAMPLE} bits por amostra`);
  }

  const bytesPerSecond =
    fmt.sampleRate * fmt.channels * (fmt.bitsPerSample / 8);

  if (dataSize === 0 || dataSize % fmt.blockAlign !== 0) {
    invalid('quantidade de dados inválida');
  }

  return { durationSeconds: dataSize / bytesPerSecond };
}
