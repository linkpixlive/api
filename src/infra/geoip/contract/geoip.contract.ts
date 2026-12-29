export interface GeoLocation {
  city: string | null;
  region: string | null;
  regionCode: string | null;
  country: string | null;
  countryCode: string | null;
}

export abstract class GeoIpContract {
  abstract lookup(ip: string): Promise<GeoLocation | null>;
}
