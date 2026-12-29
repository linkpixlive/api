import { parseVoiceWav } from './wav.util';

function buildWav({
  sampleRate = 16_000,
  channels = 1,
  bitsPerSample = 16,
  audioFormat = 1,
  seconds = 1,
}: {
  sampleRate?: number;
  channels?: number;
  bitsPerSample?: number;
  audioFormat?: number;
  seconds?: number;
} = {}): Buffer {
  const bytesPerSample = bitsPerSample / 8;
  const dataSize = Math.round(sampleRate * channels * bytesPerSample * seconds);
  const buffer = Buffer.alloc(44 + dataSize);

  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(audioFormat, 20);
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * channels * bytesPerSample, 28);
  buffer.writeUInt16LE(channels * bytesPerSample, 32);
  buffer.writeUInt16LE(bitsPerSample, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataSize, 40);

  return buffer;
}

describe('parseVoiceWav', () => {
  it('aceita WAV PCM mono 16 kHz 16 bits e calcula a duração', () => {
    expect(parseVoiceWav(buildWav({ seconds: 2.5 }))).toEqual({
      durationSeconds: 2.5,
    });
  });

  it('ignora chunks extras antes de fmt/data', () => {
    const base = buildWav({ seconds: 1 });
    const extra = Buffer.alloc(8 + 4);
    extra.write('LIST', 0, 'ascii');
    extra.writeUInt32LE(4, 4);
    const wav = Buffer.concat([base.subarray(0, 12), extra, base.subarray(12)]);

    expect(parseVoiceWav(wav).durationSeconds).toBe(1);
  });

  it.each([
    ['não é RIFF/WAVE', Buffer.from('nao-e-um-wav')],
    ['PCM float (formato 3)', buildWav({ audioFormat: 3 })],
    ['estéreo', buildWav({ channels: 2 })],
    ['taxa diferente de 16 kHz', buildWav({ sampleRate: 44_100 })],
    ['8 bits', buildWav({ bitsPerSample: 8 })],
  ])('rejeita %s', (_, buffer) => {
    expect(() => parseVoiceWav(buffer)).toThrow(/WAV inválido/);
  });

  it('rejeita arquivo truncado no chunk data', () => {
    const wav = buildWav({ seconds: 1 });

    expect(() => parseVoiceWav(wav.subarray(0, wav.length - 10))).toThrow(
      /WAV inválido/,
    );
  });

  it('rejeita WAV sem dados de áudio', () => {
    const wav = buildWav({ seconds: 0 });

    expect(() => parseVoiceWav(wav)).toThrow(/WAV inválido/);
  });

  it('rejeita cabeçalho incompleto', () => {
    expect(() => parseVoiceWav(Buffer.alloc(4))).toThrow(/WAV inválido/);
  });
});
