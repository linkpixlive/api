import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { GeoIpContract } from './contract/geoip.contract';
import { IpWhoisService } from './ipwhois/ipwhois.service';

@Module({
  imports: [HttpModule],
  providers: [
    {
      provide: GeoIpContract,
      useClass: IpWhoisService,
    },
  ],
  exports: [GeoIpContract],
})
export class GeoIpModule {}
