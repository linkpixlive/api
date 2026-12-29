import type { Request } from 'express';
import { isIP } from 'node:net';
import type { GeoLocation } from 'src/infra/geoip/contract/geoip.contract';

export interface SessionRequestContext {
  ip: string | null;
  userAgent: string | null;
}

export function normalizeIp(ip?: string | null): string | null {
  if (!ip) return null;

  let value = ip.trim();
  if (!value) return null;

  if (value.toLowerCase().startsWith('::ffff:')) {
    value = value.slice('::ffff:'.length);
  }

  return isIP(value) ? value : null;
}

export function isPrivateIp(ip: string): boolean {
  const normalized = normalizeIp(ip);
  if (!normalized) return true;

  if (isIP(normalized) === 4) {
    const [a, b] = normalized.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }

  const lower = normalized.toLowerCase();
  return (
    lower === '::' ||
    lower === '::1' ||
    lower.startsWith('fc') ||
    lower.startsWith('fd') ||
    lower.startsWith('fe8') ||
    lower.startsWith('fe9') ||
    lower.startsWith('fea') ||
    lower.startsWith('feb')
  );
}

export function parseUserAgent(userAgent?: string | null): string | null {
  if (!userAgent) return null;

  const browser = detectBrowser(userAgent);
  const os = detectOs(userAgent);

  if (!browser || !os) return null;

  return `${browser} no ${os}`;
}

function detectBrowser(ua: string): string | null {
  if (/Edg(?:e|A|iOS)?\//i.test(ua)) return 'Edge';
  if (/OPR\/|Opera/i.test(ua)) return 'Opera';
  if (/Firefox\/|FxiOS\//i.test(ua)) return 'Firefox';
  if (/Chrome\/|CriOS\//i.test(ua)) return 'Chrome';
  if (/Safari\//i.test(ua)) return 'Safari';
  return null;
}

function detectOs(ua: string): string | null {
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/Android/i.test(ua)) return 'Android';
  if (/Windows NT/i.test(ua)) return 'Windows';
  if (/CrOS/i.test(ua)) return 'ChromeOS';
  if (/Mac OS X|Macintosh/i.test(ua)) return 'macOS';
  if (/Linux/i.test(ua)) return 'Linux';
  return null;
}

export function formatSessionDateTime(date: Date | string): string {
  const parsed = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(parsed.getTime())) return '';

  const parts = new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(parsed);

  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((item) => item.type === type)?.value ?? '';

  return `${part('day')}/${part('month')}/${part('year')} às ${part('hour')}:${part('minute')} (horário de Brasília)`;
}

export function formatLocation(
  geo: Partial<GeoLocation> | null,
): string | null {
  if (!geo) return null;

  const parts: string[] = [];

  if (geo.city?.trim()) parts.push(geo.city.trim());

  const region = geo.regionCode?.trim() || geo.region?.trim();
  if (region) parts.push(region);

  const country = localizeCountry(geo.countryCode) ?? geo.country?.trim();
  if (country) parts.push(country);

  return parts.length ? parts.join(', ') : null;
}

function localizeCountry(countryCode?: string | null): string | null {
  if (!countryCode?.trim()) return null;

  try {
    const displayNames = new Intl.DisplayNames(['pt-BR'], { type: 'region' });
    return displayNames.of(countryCode.trim().toUpperCase()) ?? null;
  } catch {
    return null;
  }
}

export function getSessionRequestContext(
  request: Pick<Request, 'ip' | 'headers'>,
): SessionRequestContext {
  const userAgent = request.headers['user-agent'];
  const clientIpHeader = request.headers['x-client-ip'];
  const clientIp =
    typeof clientIpHeader === 'string' ? normalizeIp(clientIpHeader) : null;
  // O SSR do site (Vercel) repassa o IP real do navegador em X-Client-IP.
  const ip =
    clientIp && !isPrivateIp(clientIp) ? clientIp : normalizeIp(request.ip);

  return {
    ip,
    userAgent: typeof userAgent === 'string' ? userAgent : null,
  };
}
