import { of, throwError } from 'rxjs';
import { IpWhoisService } from './ipwhois.service';

describe('IpWhoisService', () => {
  let httpService: { get: jest.Mock };
  let service: IpWhoisService;

  beforeEach(() => {
    httpService = { get: jest.fn() };
    service = new IpWhoisService(httpService as never);
  });

  it('mapeia resposta de sucesso do ipwho.is', async () => {
    httpService.get.mockReturnValue(
      of({
        data: {
          success: true,
          city: 'Sao Paulo',
          region: 'Sao Paulo',
          region_code: 'SP',
          country: 'Brazil',
          country_code: 'BR',
        },
      }),
    );

    await expect(service.lookup('203.0.113.10')).resolves.toEqual({
      city: 'Sao Paulo',
      region: 'Sao Paulo',
      regionCode: 'SP',
      country: 'Brazil',
      countryCode: 'BR',
    });
    expect(httpService.get).toHaveBeenCalledWith(
      'https://ipwho.is/203.0.113.10',
      expect.objectContaining({ timeout: 1500 }),
    );
  });

  it('retorna null quando success é false', async () => {
    httpService.get.mockReturnValue(
      of({ data: { success: false, message: 'invalid ip' } }),
    );

    await expect(service.lookup('203.0.113.10')).resolves.toBeNull();
  });

  it('retorna null em erro HTTP/timeout sem lançar', async () => {
    httpService.get.mockReturnValue(
      throwError(() => new Error('timeout of 1500ms exceeded')),
    );

    await expect(service.lookup('203.0.113.10')).resolves.toBeNull();
  });

  it('não dispara HTTP para IP privado ou inválido', async () => {
    await expect(service.lookup('127.0.0.1')).resolves.toBeNull();
    await expect(service.lookup('192.168.0.10')).resolves.toBeNull();
    await expect(service.lookup('não-é-ip')).resolves.toBeNull();

    expect(httpService.get).not.toHaveBeenCalled();
  });
});
