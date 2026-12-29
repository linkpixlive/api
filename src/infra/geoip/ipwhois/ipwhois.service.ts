import { HttpService } from '@nestjs/axios';
import { Injectable, Logger } from '@nestjs/common';
import { isIP } from 'node:net';
import { firstValueFrom, timeout } from 'rxjs';
import { isPrivateIp } from 'src/common/utils/session-context.util';
import { GeoIpContract, GeoLocation } from '../contract/geoip.contract';

interface IpWhoisResponse {
  success?: boolean;
  city?: string | null;
  region?: string | null;
  region_code?: string | null;
  country?: string | null;
  country_code?: string | null;
}

const GEOIP_TIMEOUT_MS = 1500;

@Injectable()
export class IpWhoisService extends GeoIpContract {
  private readonly logger = new Logger(IpWhoisService.name);

  constructor(private readonly httpService: HttpService) {
    super();
  }

  async lookup(ip: string): Promise<GeoLocation | null> {
    if (!ip || isIP(ip) === 0 || isPrivateIp(ip)) return null;

    try {
      const { data } = await firstValueFrom(
        this.httpService
          .get<IpWhoisResponse>(`https://ipwho.is/${ip}`, {
            timeout: GEOIP_TIMEOUT_MS,
          })
          .pipe(timeout(GEOIP_TIMEOUT_MS)),
      );

      if (!data || data.success !== true) return null;

      return {
        city: data.city ?? null,
        region: data.region ?? null,
        regionCode: data.region_code ?? null,
        country: data.country ?? null,
        countryCode: data.country_code ?? null,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`GeoIP lookup falhou para ${ip}: ${message}`);
      return null;
    }
  }
}
