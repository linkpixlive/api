import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import bcrypt from 'bcryptjs';
import { generateSecret, generateSync } from 'otplib';
import { hashData, encryptData } from 'src/common/utils/crypto.util';
import { REDIS_TTL, RedisKeys } from 'src/infra/redis/redis-keys';
import { VerificationService } from './verification.service';
import { AuthService, type StoredSession } from './auth.service';

const ENCRYPTION_KEY = 'a'.repeat(64);
const SESSION_CONTEXT = { ip: null, userAgent: null };

const AUTH_USER = {
  id: 'user-1',
  active: true,
  name: 'Streamer',
  username: 'streamer',
  email: 'user@email.com',
} as never;

describe('AuthService — cadastro email-first', () => {
  let usersRepository: Record<string, jest.Mock>;
  let jwtService: Record<string, jest.Mock>;
  let configService: Record<string, jest.Mock>;
  let profileService: Record<string, jest.Mock>;
  let redisStore: Map<string, unknown>;
  let redisService: Record<string, jest.Mock>;
  let sentEmails: Array<{
    to: string;
    subject: string;
    context: Record<string, unknown>;
  }>;
  let service: AuthService;

  const EMAIL = 'novo@email.com';

  const verificationService = () =>
    new VerificationService(redisService as never, emailService() as never);

  const emailService = () => ({
    sendEmail: jest.fn(
      (payload: {
        to: string;
        subject: string;
        context: Record<string, unknown>;
      }) => {
        sentEmails.push(payload);
        return Promise.resolve();
      },
    ),
  });

  const buildService = () =>
    new AuthService(
      usersRepository as never,
      {} as never, // changePassRepository não é usado neste fluxo
      jwtService as never,
      emailService() as never,
      redisService as never,
      configService as never,
      profileService as never,
      verificationService(),
      { lookup: jest.fn().mockResolvedValue(null) } as never,
      { disconnectSession: jest.fn() } as never,
    );

  beforeEach(() => {
    process.env.ENCRYPTION_KEY = ENCRYPTION_KEY;

    redisStore = new Map();
    redisService = {
      get: jest.fn((key: string) => Promise.resolve(redisStore.get(key))),
      setWithExpire: jest.fn((key: string, _ttl: number, value: unknown) => {
        redisStore.set(key, value);
        return Promise.resolve();
      }),
      remove: jest.fn((key: string) => {
        redisStore.delete(key);
        return Promise.resolve();
      }),
      incrementWithExpire: jest.fn((key: string) => {
        const current = Number(redisStore.get(key) ?? 0) + 1;
        redisStore.set(key, current);
        return Promise.resolve(current);
      }),
      addToList: jest.fn((key: string, value: string) => {
        const list = (redisStore.get(key) as string[]) ?? [];
        list.push(value);
        redisStore.set(key, list);
        return Promise.resolve();
      }),
      setExpire: jest.fn(() => Promise.resolve()),
      getList: jest.fn(() => Promise.resolve([])),
      removeFromList: jest.fn(() => Promise.resolve()),
    };
    sentEmails = [];

    usersRepository = {
      findByEmail: jest.fn().mockResolvedValue(null),
      findByUsername: jest.fn().mockResolvedValue(null),
      findByCpfHash: jest.fn().mockResolvedValue(null),
      create: jest.fn((data: Record<string, unknown>) =>
        Promise.resolve({
          id: 'user-new',
          ...data,
        }),
      ),
      update: jest.fn((_id: string, data: Record<string, unknown>) =>
        Promise.resolve({ id: 'user-legacy', totpEnabled: false, ...data }),
      ),
      findById: jest.fn().mockResolvedValue(null),
    };
    jwtService = { signAsync: jest.fn().mockResolvedValue('jwt-token') };
    configService = { get: jest.fn(() => 20) };
    profileService = {
      validateUsernameAvailability: jest.fn().mockResolvedValue(undefined),
    };

    service = buildService();
  });

  const sendOtp = async () => {
    await service.registerInit(EMAIL);
    expect(sentEmails).toHaveLength(1);
    return String(sentEmails[0].context.otp);
  };

  describe('registerInit', () => {
    it('e-mail novo envia código e não cria usuário', async () => {
      const message = await service.registerInit(EMAIL);

      expect(message).toBe('Verifique seu email e finalize o cadastro.');
      expect(sentEmails).toHaveLength(1);
      expect(sentEmails[0].to).toBe(EMAIL);
      expect(sentEmails[0].context.otp).toMatch(/^\d{6}$/);
      expect(usersRepository.create).not.toHaveBeenCalled();
    });

    it('e-mail de conta verificada retorna 409 sem enviar código', async () => {
      usersRepository.findByEmail.mockResolvedValue({
        email: EMAIL,
        verifiedEmail: true,
      });

      await expect(service.registerInit(EMAIL)).rejects.toThrow(
        ConflictException,
      );
      expect(sentEmails).toHaveLength(0);
    });

    it('e-mail de conta legado não verificada reenvia o código', async () => {
      usersRepository.findByEmail.mockResolvedValue({
        email: EMAIL,
        verifiedEmail: false,
      });

      await expect(service.registerInit(EMAIL)).resolves.toBeDefined();
      expect(sentEmails).toHaveLength(1);
    });
  });

  describe('verifyOtp', () => {
    it('e-mail confirmado sem conta emite ticket e pede conclusão do cadastro', async () => {
      const otp = await sendOtp();

      const result = await service.verifyOtp(
        { otp, email: EMAIL },
        SESSION_CONTEXT,
      );

      expect(result).toEqual({ requiresRegistrationCompletion: true });
      expect(redisStore.has(RedisKeys.registrationVerified(EMAIL))).toBe(true);
      expect(redisStore.has(RedisKeys.otpVerification(EMAIL))).toBe(false);
      expect(usersRepository.update).not.toHaveBeenCalled();
    });

    it('conta legado não verificada é marcada como verificada e recebe JWT', async () => {
      const otp = await sendOtp();
      usersRepository.findByEmail.mockResolvedValue({
        id: 'user-legacy',
        email: EMAIL,
        verifiedEmail: false,
        totpEnabled: false,
      });

      const result = await service.verifyOtp(
        { otp, email: EMAIL },
        SESSION_CONTEXT,
      );

      expect(result).toBe('jwt-token');
      expect(usersRepository.update).toHaveBeenCalledWith('user-legacy', {
        verifiedEmail: true,
      });
      expect(redisStore.has(RedisKeys.registrationVerified(EMAIL))).toBe(false);
    });

    it('ticket não é emitido com OTP errado', async () => {
      await sendOtp();

      await expect(
        service.verifyOtp({ otp: '000000', email: EMAIL }, SESSION_CONTEXT),
      ).rejects.toThrow(BadRequestException);
      expect(redisStore.has(RedisKeys.registrationVerified(EMAIL))).toBe(false);
    });
  });

  describe('register', () => {
    const dto = {
      name: 'Novo Usuário',
      username: 'novousuario',
      email: EMAIL,
      password: 'SenhaForte1',
      cpf: '11144477735',
    };

    const completeEmailStep = async () => {
      const otp = await sendOtp();
      await service.verifyOtp({ otp, email: EMAIL }, SESSION_CONTEXT);
    };

    it('sem ticket de e-mail confirmado rejeita sem criar usuário', async () => {
      await expect(service.register(dto, SESSION_CONTEXT)).rejects.toThrow(
        new BadRequestException('Confirme seu e-mail antes de continuar.'),
      );
      expect(usersRepository.create).not.toHaveBeenCalled();
    });

    it('fluxo completo: cria usuário verificado, consome ticket e retorna JWT', async () => {
      await completeEmailStep();

      const token = await service.register(dto, SESSION_CONTEXT);

      expect(token).toBe('jwt-token');
      expect(usersRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: dto.name,
          username: dto.username,
          email: EMAIL,
          verifiedEmail: true,
        }),
      );
      expect(redisStore.has(RedisKeys.registrationVerified(EMAIL))).toBe(false);
      expect(jwtService.signAsync).toHaveBeenCalledWith(
        expect.objectContaining({ sub: 'user-new' }),
      );
    });

    it('username em uso rejeita e preserva o ticket', async () => {
      await completeEmailStep();
      usersRepository.findByUsername.mockResolvedValue({
        email: 'outro@email.com',
      });

      await expect(service.register(dto, SESSION_CONTEXT)).rejects.toThrow(
        ConflictException,
      );
      expect(usersRepository.create).not.toHaveBeenCalled();
      expect(redisStore.has(RedisKeys.registrationVerified(EMAIL))).toBe(true);
    });

    it('cpf em uso rejeita', async () => {
      await completeEmailStep();
      usersRepository.findByCpfHash.mockResolvedValue({
        email: 'outro@email.com',
      });

      await expect(service.register(dto, SESSION_CONTEXT)).rejects.toThrow(
        ConflictException,
      );
      expect(usersRepository.create).not.toHaveBeenCalled();
    });

    it('corrida: conta criada após a confirmação do e-mail rejeita', async () => {
      await completeEmailStep();
      usersRepository.findByEmail.mockResolvedValue({
        email: EMAIL,
        verifiedEmail: true,
      });

      await expect(service.register(dto, SESSION_CONTEXT)).rejects.toThrow(
        ConflictException,
      );
      expect(usersRepository.create).not.toHaveBeenCalled();
    });

    it('username pertencente ao próprio e-mail não conflita', async () => {
      await completeEmailStep();
      usersRepository.findByUsername.mockResolvedValue({
        email: EMAIL,
        username: dto.username,
      });

      await expect(service.register(dto, SESSION_CONTEXT)).resolves.toBe(
        'jwt-token',
      );
    });
  });
});

describe('AuthService — cache local de sessão', () => {
  const SID = 'sid-1';
  const USER_ID = 'user-1';

  let usersRepo: Record<string, jest.Mock>;
  let redisService: Record<string, jest.Mock>;
  let service: AuthService;
  let now: number;

  const buildService = () =>
    new AuthService(
      usersRepo as never,
      {} as never,
      {
        signAsync: jest.fn(),
        verifyAsync: jest.fn().mockResolvedValue({ sub: USER_ID, sid: SID }),
      } as never,
      {} as never,
      redisService as never,
      {} as never,
      {} as never,
      {} as never,
      { lookup: jest.fn().mockResolvedValue(null) } as never,
      { disconnectSession: jest.fn() } as never,
    );

  beforeEach(() => {
    now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);

    usersRepo = { findByIdForAuth: jest.fn().mockResolvedValue(AUTH_USER) };

    redisService = {
      // sessão válida no Redis: auth:session:<sid> = userId
      get: jest.fn((key: string) =>
        Promise.resolve(key === RedisKeys.session(SID) ? USER_ID : null),
      ),
      remove: jest.fn().mockResolvedValue(undefined),
      removeFromList: jest.fn().mockResolvedValue(undefined),
      getList: jest.fn().mockResolvedValue([SID, 'sid-2', 'sid-3']),
    };

    service = buildService();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const validate = () => service.validateSessionToken(`valid-token:${SID}`);

  it('primeiro request consulta Redis+DB, segundo sai do cache', async () => {
    const first = await validate();
    const second = await validate();

    expect(first.user).toBe(AUTH_USER);
    expect(second.user).toBe(AUTH_USER);
    expect(redisService.get).toHaveBeenCalledTimes(1);
    expect(usersRepo.findByIdForAuth).toHaveBeenCalledTimes(1);
  });

  it('jwt exige sub e sid', async () => {
    const broken = new AuthService(
      usersRepo as never,
      {} as never,
      {
        signAsync: jest.fn(),
        verifyAsync: jest.fn().mockResolvedValue({}),
      } as never,
      {} as never,
      redisService as never,
      {} as never,
      {} as never,
      {} as never,
      { lookup: jest.fn().mockResolvedValue(null) } as never,
      { disconnectSession: jest.fn() } as never,
    );

    await expect(
      broken.validateSessionToken('token-sem-payload'),
    ).rejects.toThrow(UnauthorizedException);
    expect(redisService.get).not.toHaveBeenCalled();
  });

  it('sessão revogada no Redis nunca repopula o cache', async () => {
    redisService.get = jest.fn(() => Promise.resolve(null));
    await expect(validate()).rejects.toThrow(UnauthorizedException);

    redisService.get = jest.fn((key: string) =>
      Promise.resolve(key === RedisKeys.session(SID) ? USER_ID : null),
    );
    await validate();
    expect(redisService.get).toHaveBeenCalledTimes(1);
    expect(usersRepo.findByIdForAuth).toHaveBeenCalledTimes(1);
  });

  it('entrada do cache expira após 30s', async () => {
    await validate();

    now += 29_999;
    await validate();
    expect(redisService.get).toHaveBeenCalledTimes(1);
    expect(usersRepo.findByIdForAuth).toHaveBeenCalledTimes(1);

    now += 1;
    await validate();
    expect(redisService.get).toHaveBeenCalledTimes(2);
    expect(usersRepo.findByIdForAuth).toHaveBeenCalledTimes(2);
  });

  it('logout invalida o cache na hora', async () => {
    await validate();
    await service.logout(SID, USER_ID);
    redisService.get = jest.fn((key: string) =>
      Promise.resolve(key === RedisKeys.session(SID) ? USER_ID : null),
    );
    await validate();
    expect(redisService.get).toHaveBeenCalledTimes(1);
  });

  it('killAllSessions (logout-all / troca de senha) invalida o cache da sessão morta', async () => {
    await validate();

    await service.killAllSessions(USER_ID);

    redisService.get = jest.fn((key: string) =>
      Promise.resolve(key === RedisKeys.session(SID) ? USER_ID : null),
    );
    await validate();
    expect(redisService.get).toHaveBeenCalledTimes(1);
  });
});

describe('AuthService — sessões, trava de 24h e alerta de login', () => {
  const USER_ID = 'user-1';
  const CURRENT_SID = '11111111-1111-4111-8111-111111111111';
  const OTHER_SID = '22222222-2222-4222-8222-222222222222';
  const THIRD_SID = '33333333-3333-4333-8333-333333333333';
  const HOUR_MS = 60 * 60 * 1000;
  const EMAIL = 'user@email.com';
  const PASSWORD = 'SenhaAtual1';
  const CHROME_WINDOWS_UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
  const GEO = {
    city: 'Sao Paulo',
    region: 'Sao Paulo',
    regionCode: 'SP',
    country: 'Brazil',
    countryCode: 'BR',
  };

  let usersRepository: Record<string, jest.Mock>;
  let profileService: Record<string, jest.Mock>;
  let emailService: Record<string, jest.Mock>;
  let redisStore: Map<string, unknown>;
  let redisService: Record<string, jest.Mock>;
  let geoIpContract: Record<string, jest.Mock>;
  let dashboardGateway: Record<string, jest.Mock>;
  let jwtService: Record<string, jest.Mock>;
  let service: AuthService;
  let passwordHash: string;
  let totpEnabled: boolean;
  let totpSecret: string;

  beforeAll(async () => {
    passwordHash = await bcrypt.hash(PASSWORD, 4);
  });

  const freshUser = () => ({
    id: USER_ID,
    email: EMAIL,
    name: 'Streamer',
    password: passwordHash,
    totpEnabled,
    totpSecret: totpEnabled ? encryptData(totpSecret) : null,
  });

  const stored = (overrides: Partial<StoredSession> = {}): StoredSession => ({
    userId: USER_ID,
    createdAt: new Date().toISOString(),
    ip: '203.0.113.10',
    device: 'Chrome no Windows',
    location: 'Sao Paulo, SP, Brasil',
    ...overrides,
  });

  const hoursAgo = (hours: number) =>
    new Date(Date.now() - hours * HOUR_MS).toISOString();

  const seedSet = (sids: string[]) => {
    redisStore.set(RedisKeys.userSessions(USER_ID), new Set(sids));
  };

  const seedSession = (sid: string, value: unknown) => {
    redisStore.set(RedisKeys.session(sid), value);
  };

  beforeEach(() => {
    process.env.ENCRYPTION_KEY = ENCRYPTION_KEY;
    totpEnabled = false;
    totpSecret = generateSecret();
    redisStore = new Map();

    redisService = {
      get: jest.fn((key: string) =>
        Promise.resolve(redisStore.get(key) ?? null),
      ),
      setWithExpire: jest.fn((key: string, _ttl: number, value: unknown) => {
        redisStore.set(key, value);
        return Promise.resolve();
      }),
      remove: jest.fn((key: string) => {
        redisStore.delete(key);
        return Promise.resolve();
      }),
      addToList: jest.fn((key: string, value: string) => {
        const set = (redisStore.get(key) as Set<string>) ?? new Set<string>();
        set.add(value);
        redisStore.set(key, set);
        return Promise.resolve();
      }),
      getList: jest.fn((key: string) => {
        const set = redisStore.get(key) as Set<string> | undefined;
        return Promise.resolve(set ? [...set] : []);
      }),
      removeFromList: jest.fn((key: string, value: string) => {
        (redisStore.get(key) as Set<string> | undefined)?.delete(value);
        return Promise.resolve();
      }),
      setExpire: jest.fn(() => Promise.resolve()),
    };

    usersRepository = {
      findById: jest.fn(() => Promise.resolve(freshUser())),
      findByIdForAuth: jest.fn().mockResolvedValue(AUTH_USER),
      findByEmail: jest.fn(() =>
        Promise.resolve({
          ...freshUser(),
          active: true,
          verifiedEmail: true,
          totpEnabled: false,
          totpSecret: null,
        }),
      ),
      findByUsername: jest.fn().mockResolvedValue(null),
      findByCpfHash: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: USER_ID }),
      update: jest
        .fn()
        .mockResolvedValue({ ...freshUser(), verifiedEmail: true }),
    };
    profileService = {
      validateUsernameAvailability: jest.fn().mockResolvedValue(undefined),
    };
    emailService = { sendEmail: jest.fn().mockResolvedValue(undefined) };
    geoIpContract = { lookup: jest.fn().mockResolvedValue(GEO) };
    dashboardGateway = { disconnectSession: jest.fn() };
    jwtService = {
      signAsync: jest.fn().mockResolvedValue('jwt-token'),
      verifyAsync: jest
        .fn()
        .mockResolvedValue({ sub: USER_ID, sid: CURRENT_SID }),
    };

    service = new AuthService(
      usersRepository as never,
      {} as never,
      jwtService as never,
      emailService as never,
      redisService as never,
      { get: jest.fn(() => 20) } as never,
      profileService as never,
      {} as never,
      geoIpContract as never,
      dashboardGateway as never,
    );
  });

  describe('validação de sessão', () => {
    it('aceita objeto novo e string legada', async () => {
      seedSession(CURRENT_SID, stored());

      await expect(service.validateSessionToken('token')).resolves.toEqual({
        user: AUTH_USER,
        sid: CURRENT_SID,
      });

      redisStore.clear();
      seedSession(CURRENT_SID, USER_ID);

      await expect(service.validateSessionToken('token')).resolves.toEqual({
        user: AUTH_USER,
        sid: CURRENT_SID,
      });
    });

    it('rejeita userId divergente do payload', async () => {
      seedSession(CURRENT_SID, stored({ userId: 'outro-usuario' }));

      await expect(service.validateSessionToken('token')).rejects.toThrow(
        UnauthorizedException,
      );
    });
  });

  describe('createSession e e-mail de novo acesso', () => {
    it('login grava metadados, geolocaliza, cacheia no Redis e enfileira o e-mail', async () => {
      await service.login(
        { email: EMAIL, password: PASSWORD },
        { ip: '::ffff:203.0.113.10', userAgent: CHROME_WINDOWS_UA },
      );

      const { sid } = jwtService.signAsync.mock.calls[0][0] as {
        sid: string;
      };
      const saved = redisStore.get(RedisKeys.session(sid)) as StoredSession;

      expect(saved).toEqual(
        expect.objectContaining({
          userId: USER_ID,
          ip: '203.0.113.10',
          device: 'Chrome no Windows',
          location: 'Sao Paulo, SP, Brasil',
        }),
      );
      expect(typeof saved.createdAt).toBe('string');
      expect(redisStore.get(RedisKeys.geoIp('203.0.113.10'))).toBe(
        'Sao Paulo, SP, Brasil',
      );
      expect(redisService.setWithExpire).toHaveBeenCalledWith(
        RedisKeys.geoIp('203.0.113.10'),
        REDIS_TTL.geoIp,
        'Sao Paulo, SP, Brasil',
      );
      expect(emailService.sendEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          to: EMAIL,
          subject: 'Novo acesso à sua conta LinkPix',
          templateName: 'new-session',
          context: expect.objectContaining({
            device: 'Chrome no Windows',
            ip: '203.0.113.10',
            location: 'Sao Paulo, SP, Brasil',
            manageUrl: 'https://linkpix.com.br/conta',
            dateTime: expect.stringContaining('(horário de Brasília)'),
          }),
        }),
      );
    });

    it('usa cache de geolocalização sem chamar o provedor', async () => {
      redisStore.set(RedisKeys.geoIp('203.0.113.10'), 'Curitiba, PR, Brasil');

      await service.login(
        { email: EMAIL, password: PASSWORD },
        { ip: '203.0.113.10', userAgent: null },
      );

      const { sid } = jwtService.signAsync.mock.calls[0][0] as {
        sid: string;
      };
      const saved = redisStore.get(RedisKeys.session(sid)) as StoredSession;

      expect(saved.location).toBe('Curitiba, PR, Brasil');
      expect(geoIpContract.lookup).not.toHaveBeenCalled();
    });

    it('falha na geolocalização degrada para location null e não derruba o login', async () => {
      geoIpContract.lookup.mockRejectedValue(new Error('timeout'));

      await expect(
        service.login(
          { email: EMAIL, password: PASSWORD },
          { ip: '203.0.113.10', userAgent: CHROME_WINDOWS_UA },
        ),
      ).resolves.toBe('jwt-token');

      const { sid } = jwtService.signAsync.mock.calls[0][0] as {
        sid: string;
      };
      const saved = redisStore.get(RedisKeys.session(sid)) as StoredSession;

      expect(saved.location).toBeNull();
      expect(redisStore.has(RedisKeys.geoIp('203.0.113.10'))).toBe(false);
      expect(emailService.sendEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          context: expect.objectContaining({
            location: 'Localização indisponível',
          }),
        }),
      );
    });

    it('IP privado não chama o provedor de geolocalização', async () => {
      await service.login(
        { email: EMAIL, password: PASSWORD },
        { ip: '127.0.0.1', userAgent: null },
      );

      const { sid } = jwtService.signAsync.mock.calls[0][0] as {
        sid: string;
      };
      const saved = redisStore.get(RedisKeys.session(sid)) as StoredSession;

      expect(saved.ip).toBe('127.0.0.1');
      expect(saved.location).toBeNull();
      expect(geoIpContract.lookup).not.toHaveBeenCalled();
    });

    it('falha ao enfileirar o e-mail não derruba o login', async () => {
      emailService.sendEmail.mockRejectedValue(new Error('fila fora'));

      await expect(
        service.login(
          { email: EMAIL, password: PASSWORD },
          { ip: null, userAgent: null },
        ),
      ).resolves.toBe('jwt-token');
    });

    it('login-2fa enfileira o e-mail de novo acesso', async () => {
      totpEnabled = true;
      const nonce = 'nonce-1';
      redisStore.set(RedisKeys.authPending2fa(nonce), { userId: USER_ID });
      usersRepository.findByEmail.mockResolvedValue({
        ...freshUser(),
        active: true,
        verifiedEmail: true,
      });
      const totp = generateSync({ secret: totpSecret });

      await expect(
        service.login2fa(
          { email: EMAIL, password: PASSWORD, totp, nonce },
          { ip: '203.0.113.10', userAgent: CHROME_WINDOWS_UA },
        ),
      ).resolves.toBe('jwt-token');

      expect(emailService.sendEmail).toHaveBeenCalledWith(
        expect.objectContaining({ templateName: 'new-session' }),
      );
    });

    it('verify-otp de conta existente enfileira o e-mail de novo acesso', async () => {
      const otp = '123456';
      redisStore.set(RedisKeys.otpVerification(EMAIL), {
        otp: hashData(otp),
        createdAt: new Date(),
      });
      usersRepository.findByEmail.mockResolvedValue({
        id: USER_ID,
        email: EMAIL,
        verifiedEmail: false,
        totpEnabled: false,
      });
      usersRepository.update.mockResolvedValue({
        id: USER_ID,
        email: EMAIL,
        verifiedEmail: true,
        totpEnabled: false,
      });

      await expect(
        service.verifyOtp({ otp, email: EMAIL }, { ip: null, userAgent: null }),
      ).resolves.toBe('jwt-token');

      expect(emailService.sendEmail).toHaveBeenCalledWith(
        expect.objectContaining({ templateName: 'new-session' }),
      );
    });

    it('register cria sessão com metadados mas não envia e-mail de novo acesso', async () => {
      redisStore.set(RedisKeys.registrationVerified('novo@email.com'), {
        verifiedAt: new Date(),
      });
      usersRepository.findByEmail.mockResolvedValue(null);

      await expect(
        service.register(
          {
            name: 'Novo Usuário',
            username: 'novousuario',
            email: 'novo@email.com',
            password: 'SenhaForte1',
            cpf: '11144477735',
          },
          { ip: '203.0.113.10', userAgent: CHROME_WINDOWS_UA },
        ),
      ).resolves.toBe('jwt-token');

      const { sid } = jwtService.signAsync.mock.calls[0][0] as {
        sid: string;
      };
      const saved = redisStore.get(RedisKeys.session(sid)) as StoredSession;

      expect(saved).toEqual(
        expect.objectContaining({
          userId: USER_ID,
          ip: '203.0.113.10',
          device: 'Chrome no Windows',
        }),
      );
      expect(emailService.sendEmail).not.toHaveBeenCalled();
    });
  });

  describe('trava de 24h e step-up', () => {
    const dto = { password: PASSWORD };

    it('sessão atual com menos de 24h recebe 403 antes do step-up', async () => {
      seedSet([CURRENT_SID, OTHER_SID]);
      seedSession(CURRENT_SID, stored({ createdAt: hoursAgo(1) }));
      seedSession(OTHER_SID, stored({ createdAt: hoursAgo(2) }));

      await expect(
        service.revokeSession(USER_ID, CURRENT_SID, OTHER_SID, dto),
      ).rejects.toThrow(ForbiddenException);

      expect(usersRepository.findById).not.toHaveBeenCalled();
      expect(redisStore.has(RedisKeys.session(OTHER_SID))).toBe(true);
      expect(dashboardGateway.disconnectSession).not.toHaveBeenCalled();
    });

    it('revokeOtherSessions também aplica a trava de 24h', async () => {
      seedSet([CURRENT_SID, OTHER_SID]);
      seedSession(CURRENT_SID, stored({ createdAt: hoursAgo(23) }));
      seedSession(OTHER_SID, stored({ createdAt: hoursAgo(25) }));

      await expect(
        service.revokeOtherSessions(USER_ID, CURRENT_SID, dto),
      ).rejects.toThrow(ForbiddenException);
      expect(redisStore.has(RedisKeys.session(OTHER_SID))).toBe(true);
    });

    it('senha inválida retorna 401 sem apagar nada (mesmo com alvo inexistente)', async () => {
      seedSet([CURRENT_SID]);
      seedSession(CURRENT_SID, stored({ createdAt: hoursAgo(25) }));

      await expect(
        service.revokeSession(USER_ID, CURRENT_SID, OTHER_SID, {
          password: 'senha-errada',
        }),
      ).rejects.toThrow(UnauthorizedException);

      expect(redisStore.has(RedisKeys.session(CURRENT_SID))).toBe(true);
      expect(dashboardGateway.disconnectSession).not.toHaveBeenCalled();
    });

    it('com 2FA ativo exige TOTP válido', async () => {
      totpEnabled = true;
      seedSet([CURRENT_SID, OTHER_SID]);
      seedSession(CURRENT_SID, stored({ createdAt: hoursAgo(25) }));
      seedSession(OTHER_SID, stored({ createdAt: hoursAgo(26) }));

      await expect(
        service.revokeSession(USER_ID, CURRENT_SID, OTHER_SID, dto),
      ).rejects.toThrow(UnauthorizedException);
      expect(redisStore.has(RedisKeys.session(OTHER_SID))).toBe(true);

      const totp = generateSync({ secret: totpSecret });
      await expect(
        service.revokeSession(USER_ID, CURRENT_SID, OTHER_SID, {
          ...dto,
          totp,
        }),
      ).resolves.toEqual({ message: 'Sessão encerrada com sucesso.' });
      expect(redisStore.has(RedisKeys.session(OTHER_SID))).toBe(false);
    });

    it('sessão atual legada (sem createdAt) é elegível para revogar', async () => {
      seedSet([CURRENT_SID, OTHER_SID]);
      seedSession(CURRENT_SID, USER_ID);
      seedSession(OTHER_SID, stored({ createdAt: hoursAgo(26) }));

      await expect(
        service.revokeSession(USER_ID, CURRENT_SID, OTHER_SID, dto),
      ).resolves.toEqual({ message: 'Sessão encerrada com sucesso.' });
      expect(redisStore.has(RedisKeys.session(OTHER_SID))).toBe(false);
    });
  });

  describe('revogação individual', () => {
    const dto = { password: PASSWORD };

    const seedEligibleCurrent = () => {
      seedSession(CURRENT_SID, stored({ createdAt: hoursAgo(25) }));
    };

    it('sessão atual como alvo retorna 400', async () => {
      seedSet([CURRENT_SID]);
      seedEligibleCurrent();

      await expect(
        service.revokeSession(USER_ID, CURRENT_SID, CURRENT_SID, dto),
      ).rejects.toThrow(BadRequestException);
      expect(redisStore.has(RedisKeys.session(CURRENT_SID))).toBe(true);
    });

    it('alvo de outro usuário ou ausente retorna 404', async () => {
      seedSet([CURRENT_SID, OTHER_SID]);
      seedEligibleCurrent();
      seedSession(OTHER_SID, stored({ userId: 'outro-usuario' }));

      await expect(
        service.revokeSession(USER_ID, CURRENT_SID, OTHER_SID, dto),
      ).rejects.toThrow(NotFoundException);
      await expect(
        service.revokeSession(USER_ID, CURRENT_SID, THIRD_SID, dto),
      ).rejects.toThrow(NotFoundException);

      expect(redisStore.has(RedisKeys.session(OTHER_SID))).toBe(true);
      expect(dashboardGateway.disconnectSession).not.toHaveBeenCalled();
    });

    it('apaga só o alvo, remove do set, invalida o cache e desconecta o socket', async () => {
      seedSet([CURRENT_SID, OTHER_SID]);
      seedEligibleCurrent();
      seedSession(OTHER_SID, stored({ createdAt: hoursAgo(2) }));
      jwtService.verifyAsync.mockResolvedValue({
        sub: USER_ID,
        sid: OTHER_SID,
      });
      await service.validateSessionToken('token-alvo');

      await expect(
        service.revokeSession(USER_ID, CURRENT_SID, OTHER_SID, dto),
      ).resolves.toEqual({ message: 'Sessão encerrada com sucesso.' });

      expect(redisStore.has(RedisKeys.session(OTHER_SID))).toBe(false);
      expect(redisStore.has(RedisKeys.session(CURRENT_SID))).toBe(true);
      expect(
        (redisStore.get(RedisKeys.userSessions(USER_ID)) as Set<string>).has(
          OTHER_SID,
        ),
      ).toBe(false);
      expect(dashboardGateway.disconnectSession).toHaveBeenCalledWith(
        OTHER_SID,
      );
      expect(dashboardGateway.disconnectSession).not.toHaveBeenCalledWith(
        CURRENT_SID,
      );

      await expect(service.validateSessionToken('token-alvo')).rejects.toThrow(
        UnauthorizedException,
      );
      expect(redisStore.has(RedisKeys.session(OTHER_SID))).toBe(false);
    });
  });

  describe('revokeOtherSessions e killAllSessions', () => {
    it('preserva a atual, remove as demais e desconecta os sockets delas', async () => {
      seedSet([CURRENT_SID, OTHER_SID, THIRD_SID]);
      seedSession(CURRENT_SID, stored({ createdAt: hoursAgo(25) }));
      seedSession(OTHER_SID, stored({ createdAt: hoursAgo(26) }));
      seedSession(THIRD_SID, stored({ createdAt: hoursAgo(27) }));

      await expect(
        service.revokeOtherSessions(USER_ID, CURRENT_SID, {
          password: PASSWORD,
        }),
      ).resolves.toEqual({ message: 'Outras sessões encerradas com sucesso.' });

      expect(redisStore.has(RedisKeys.session(CURRENT_SID))).toBe(true);
      expect(redisStore.has(RedisKeys.session(OTHER_SID))).toBe(false);
      expect(redisStore.has(RedisKeys.session(THIRD_SID))).toBe(false);
      expect([
        ...(redisStore.get(RedisKeys.userSessions(USER_ID)) as Set<string>),
      ]).toEqual([CURRENT_SID]);
      expect(dashboardGateway.disconnectSession).toHaveBeenCalledWith(
        OTHER_SID,
      );
      expect(dashboardGateway.disconnectSession).toHaveBeenCalledWith(
        THIRD_SID,
      );
      expect(dashboardGateway.disconnectSession).not.toHaveBeenCalledWith(
        CURRENT_SID,
      );
    });

    it('killAllSessions interno continua sem trava nem step-up', async () => {
      seedSet([CURRENT_SID, OTHER_SID]);
      seedSession(CURRENT_SID, stored({ createdAt: hoursAgo(1) }));
      seedSession(OTHER_SID, stored({ createdAt: hoursAgo(1) }));

      await service.killAllSessions(USER_ID);

      expect(redisStore.has(RedisKeys.session(CURRENT_SID))).toBe(false);
      expect(redisStore.has(RedisKeys.session(OTHER_SID))).toBe(false);
      expect(usersRepository.findById).not.toHaveBeenCalled();
      expect(dashboardGateway.disconnectSession).toHaveBeenCalledWith(
        CURRENT_SID,
      );
      expect(dashboardGateway.disconnectSession).toHaveBeenCalledWith(
        OTHER_SID,
      );
    });
  });

  describe('logout', () => {
    it('sempre permitido, remove sessão e set e desconecta o socket', async () => {
      seedSet([CURRENT_SID, OTHER_SID]);
      seedSession(CURRENT_SID, stored({ createdAt: hoursAgo(0) }));
      seedSession(OTHER_SID, stored({ createdAt: hoursAgo(0) }));

      await service.logout(CURRENT_SID, USER_ID);

      expect(redisStore.has(RedisKeys.session(CURRENT_SID))).toBe(false);
      expect(redisStore.has(RedisKeys.session(OTHER_SID))).toBe(true);
      expect([
        ...(redisStore.get(RedisKeys.userSessions(USER_ID)) as Set<string>),
      ]).toEqual([OTHER_SID]);
      expect(dashboardGateway.disconnectSession).toHaveBeenCalledWith(
        CURRENT_SID,
      );
    });
  });

  describe('listSessions', () => {
    it('ignora sids expirados/divergentes, limpa órfãos e calcula a trava de 24h', async () => {
      const currentCreatedAt = hoursAgo(1);
      const expectedAvailableAt = new Date(
        Date.parse(currentCreatedAt) + 24 * HOUR_MS,
      ).toISOString();
      seedSet([CURRENT_SID, OTHER_SID, THIRD_SID, 'stale-sid']);
      seedSession(CURRENT_SID, stored({ createdAt: currentCreatedAt }));
      seedSession(OTHER_SID, stored({ createdAt: hoursAgo(2) }));
      seedSession(THIRD_SID, stored({ userId: 'outro-usuario' }));

      const result = await service.listSessions(USER_ID, CURRENT_SID);

      expect(result.sessions.map((s) => s.id)).toEqual([
        CURRENT_SID,
        OTHER_SID,
      ]);
      expect(result.sessions[0].isCurrent).toBe(true);
      expect(result.sessions[1].isCurrent).toBe(false);
      expect(result.canRevokeOthers).toBe(false);
      expect(result.revokeAvailableAt).toBe(expectedAvailableAt);
      expect(redisService.removeFromList).toHaveBeenCalledWith(
        RedisKeys.userSessions(USER_ID),
        'stale-sid',
      );
      expect(redisService.removeFromList).toHaveBeenCalledWith(
        RedisKeys.userSessions(USER_ID),
        THIRD_SID,
      );
      expect(result.sessions[0]).not.toHaveProperty('userId');
    });

    it('ordena atual primeiro, depois createdAt decrescente, legadas por último', async () => {
      seedSet([CURRENT_SID, OTHER_SID, THIRD_SID, 'legacy-other']);
      seedSession(CURRENT_SID, stored({ createdAt: hoursAgo(1) }));
      seedSession(OTHER_SID, stored({ createdAt: hoursAgo(2) }));
      seedSession(THIRD_SID, stored({ createdAt: hoursAgo(30) }));
      seedSession('legacy-other', USER_ID);

      const result = await service.listSessions(USER_ID, CURRENT_SID);

      expect(result.sessions.map((s) => s.id)).toEqual([
        CURRENT_SID,
        OTHER_SID,
        THIRD_SID,
        'legacy-other',
      ]);
      expect(result.sessions[3]).toEqual({
        id: 'legacy-other',
        device: null,
        ip: null,
        location: null,
        createdAt: null,
        isCurrent: false,
      });
    });

    it('sessão atual legada ou com >=24h libera revogação sem data de disponibilidade', async () => {
      seedSet([CURRENT_SID]);
      seedSession(CURRENT_SID, USER_ID);

      await expect(service.listSessions(USER_ID, CURRENT_SID)).resolves.toEqual(
        {
          sessions: [
            {
              id: CURRENT_SID,
              device: null,
              ip: null,
              location: null,
              createdAt: null,
              isCurrent: true,
            },
          ],
          canRevokeOthers: true,
          revokeAvailableAt: null,
        },
      );

      seedSession(CURRENT_SID, stored({ createdAt: hoursAgo(24) }));

      const result = await service.listSessions(USER_ID, CURRENT_SID);

      expect(result.canRevokeOthers).toBe(true);
      expect(result.revokeAvailableAt).toBeNull();
    });
  });
});
