import {
  formatLocation,
  formatSessionDateTime,
  getSessionRequestContext,
  isPrivateIp,
  normalizeIp,
  parseUserAgent,
} from './session-context.util';

describe('session-context.util', () => {
  describe('normalizeIp', () => {
    it('remove o prefixo IPv4 mapeado em IPv6', () => {
      expect(normalizeIp('::ffff:203.0.113.10')).toBe('203.0.113.10');
      expect(normalizeIp('::FFFF:203.0.113.10')).toBe('203.0.113.10');
    });

    it('mantém IPv4 e IPv6 válidos', () => {
      expect(normalizeIp('203.0.113.10')).toBe('203.0.113.10');
      expect(normalizeIp('2001:db8::1')).toBe('2001:db8::1');
    });

    it('retorna null para vazio ou inválido', () => {
      expect(normalizeIp(null)).toBeNull();
      expect(normalizeIp(undefined)).toBeNull();
      expect(normalizeIp('')).toBeNull();
      expect(normalizeIp('não-é-ip')).toBeNull();
      expect(normalizeIp('203.0.113.10/24')).toBeNull();
    });
  });

  describe('isPrivateIp', () => {
    it('identifica faixas privadas, loopback e link-local em IPv4', () => {
      expect(isPrivateIp('10.0.0.1')).toBe(true);
      expect(isPrivateIp('172.16.0.1')).toBe(true);
      expect(isPrivateIp('172.31.255.255')).toBe(true);
      expect(isPrivateIp('192.168.1.1')).toBe(true);
      expect(isPrivateIp('127.0.0.1')).toBe(true);
      expect(isPrivateIp('169.254.1.1')).toBe(true);
      expect(isPrivateIp('100.64.0.1')).toBe(true);
    });

    it('não considera IPs públicos como privados', () => {
      expect(isPrivateIp('203.0.113.10')).toBe(false);
      expect(isPrivateIp('172.32.0.1')).toBe(false);
      expect(isPrivateIp('8.8.8.8')).toBe(false);
    });

    it('identifica loopback, ULA e link-local em IPv6', () => {
      expect(isPrivateIp('::1')).toBe(true);
      expect(isPrivateIp('::')).toBe(true);
      expect(isPrivateIp('fc00::1')).toBe(true);
      expect(isPrivateIp('fd12:3456::1')).toBe(true);
      expect(isPrivateIp('fe80::1')).toBe(true);
      expect(isPrivateIp('2001:db8::1')).toBe(false);
    });

    it('trata IP inválido como privado (não consulta provedor)', () => {
      expect(isPrivateIp('inválido')).toBe(true);
    });
  });

  describe('parseUserAgent', () => {
    it('identifica Chrome no Windows', () => {
      const ua =
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
      expect(parseUserAgent(ua)).toBe('Chrome no Windows');
    });

    it('identifica Safari no iPhone', () => {
      const ua =
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
      expect(parseUserAgent(ua)).toBe('Safari no iPhone');
    });

    it('identifica Firefox no Linux', () => {
      const ua =
        'Mozilla/5.0 (X11; Linux x86_64; rv:121.0) Gecko/20100101 Firefox/121.0';
      expect(parseUserAgent(ua)).toBe('Firefox no Linux');
    });

    it('identifica Edge no Windows e Chrome no Android', () => {
      const edge =
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.0.0';
      const android =
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';

      expect(parseUserAgent(edge)).toBe('Edge no Windows');
      expect(parseUserAgent(android)).toBe('Chrome no Android');
    });

    it('retorna null para vazio ou desconhecido', () => {
      expect(parseUserAgent(null)).toBeNull();
      expect(parseUserAgent('')).toBeNull();
      expect(parseUserAgent('curl/8.0')).toBeNull();
      expect(
        parseUserAgent('Mozilla/5.0 (compatible; Googlebot/2.1)'),
      ).toBeNull();
    });
  });

  describe('formatSessionDateTime', () => {
    it('formata em America/Sao_Paulo com horário de Brasília', () => {
      expect(formatSessionDateTime('2026-12-28T17:32:00.000Z')).toBe(
        '28/12/2026 às 14:32 (horário de Brasília)',
      );
    });
  });

  describe('formatLocation', () => {
    it('monta cidade, UF e país localizado em pt-BR', () => {
      expect(
        formatLocation({
          city: 'Sao Paulo',
          region: 'Sao Paulo',
          regionCode: 'SP',
          country: 'Brazil',
          countryCode: 'BR',
        }),
      ).toBe('Sao Paulo, SP, Brasil');
    });

    it('aceita campos parciais e cai para region/country quando código ausente', () => {
      expect(formatLocation({ city: 'Curitiba' })).toBe('Curitiba');
      expect(formatLocation({ region: 'Paraná', country: 'Brasil' })).toBe(
        'Paraná, Brasil',
      );
      expect(formatLocation({ countryCode: 'US' })).toBe('Estados Unidos');
    });

    it('retorna null para vazio ou nulo', () => {
      expect(formatLocation(null)).toBeNull();
      expect(formatLocation({})).toBeNull();
      expect(
        formatLocation({ city: null, region: null, country: null }),
      ).toBeNull();
    });
  });

  describe('getSessionRequestContext', () => {
    it('extrai ip normalizado e user-agent da request', () => {
      const request = {
        ip: '::ffff:203.0.113.10',
        headers: { 'user-agent': 'UA-teste' },
      };

      expect(getSessionRequestContext(request)).toEqual({
        ip: '203.0.113.10',
        userAgent: 'UA-teste',
      });
    });

    it('tolera headers ausentes', () => {
      expect(getSessionRequestContext({ ip: undefined, headers: {} })).toEqual({
        ip: null,
        userAgent: null,
      });
    });

    it('prioriza X-Client-IP público repassado pelo SSR', () => {
      expect(
        getSessionRequestContext({
          ip: '::1',
          headers: {
            'x-client-ip': '203.0.113.10',
            'user-agent': 'Mozilla/5.0 Chrome/120',
          },
        }),
      ).toEqual({
        ip: '203.0.113.10',
        userAgent: 'Mozilla/5.0 Chrome/120',
      });
    });

    it('ignora X-Client-IP privado ou inválido e usa request.ip', () => {
      expect(
        getSessionRequestContext({
          ip: '198.51.100.20',
          headers: { 'x-client-ip': '::1' },
        }).ip,
      ).toBe('198.51.100.20');
      expect(
        getSessionRequestContext({
          ip: '198.51.100.20',
          headers: { 'x-client-ip': 'não-é-ip' },
        }).ip,
      ).toBe('198.51.100.20');
    });
  });
});
