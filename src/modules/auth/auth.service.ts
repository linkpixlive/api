import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
  forwardRef,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { verifySync } from 'otplib';
import {
  DUMMY_PASSWORD_HASH,
  MAX_OTP_ATTEMPTS,
  MAX_TOTP_ATTEMPTS,
  MIN_SESSION_AGE_FOR_REVOKE_MS,
} from 'src/common/constants/auth.constants';
import { assertPasswordWithOptionalTotp } from 'src/common/security/step-up.util';
import {
  decryptData,
  encryptData,
  hashData,
} from 'src/common/utils/crypto.util';
import {
  formatLocation,
  formatSessionDateTime,
  isPrivateIp,
  normalizeIp,
  parseUserAgent,
  type SessionRequestContext,
} from 'src/common/utils/session-context.util';
import { ChangePasswordRepository } from 'src/infra/db/repositories/change-password.repositories';
import { UsersRepository } from 'src/infra/db/repositories/users.repositories';
import { GeoIpContract } from 'src/infra/geoip/contract/geoip.contract';
import { EmailService } from 'src/infra/queues/email/email.service';
import { REDIS_TTL, RedisKeys } from 'src/infra/redis/redis-keys';
import { RedisService } from 'src/infra/redis/redis.service';
import { DashboardGateway } from 'src/infra/websocket/dashboard.gateway';
import { ProfileService } from '../profile/profile.service';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { Login2faDto } from './dto/login-2fa.dto';
import { LoginAuthDto } from './dto/login-auth.dto';
import { RegisterAuthDto } from './dto/register-auth.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { RevokeSessionsDto } from './dto/revoke-sessions.dto';
import { VerifyOtpDto } from './dto/verify-otp.dto';
import { VerificationService } from './verification.service';
import type { AuthenticatedUser } from './types/authenticated-user';

interface OtpData {
  otp: string;
  createdAt: Date;
}

interface Pending2fa {
  userId: string;
}

interface SessionTokenPayload {
  sub: string;
  sid: string;
}

export interface StoredSession {
  userId: string;
  createdAt: string | null;
  ip: string | null;
  device: string | null;
  location: string | null;
}

export interface SessionListItem {
  id: string;
  device: string | null;
  ip: string | null;
  location: string | null;
  createdAt: string | null;
  isCurrent: boolean;
}

export interface SessionListResult {
  sessions: SessionListItem[];
  canRevokeOthers: boolean;
  revokeAvailableAt: string | null;
}

const SESSION_CACHE_TTL_MS = 30_000;
const REVOKE_TOO_EARLY_MESSAGE =
  'Por segurança, o gerenciamento de outras sessões fica disponível 24 horas após o login.';

function normalizeStoredSession(raw: unknown): StoredSession | null {
  if (typeof raw === 'string') {
    return raw
      ? {
          userId: raw,
          createdAt: null,
          ip: null,
          device: null,
          location: null,
        }
      : null;
  }

  if (!raw || typeof raw !== 'object') return null;

  const session = raw as Record<string, unknown>;
  if (typeof session.userId !== 'string' || !session.userId) return null;

  return {
    userId: session.userId,
    createdAt: typeof session.createdAt === 'string' ? session.createdAt : null,
    ip: typeof session.ip === 'string' ? session.ip : null,
    device: typeof session.device === 'string' ? session.device : null,
    location: typeof session.location === 'string' ? session.location : null,
  };
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly sessionCache = new Map<
    string,
    { user: AuthenticatedUser; expiresAt: number }
  >();

  constructor(
    private usersRepository: UsersRepository,
    private changePassRepository: ChangePasswordRepository,
    private jwtService: JwtService,
    private emailService: EmailService,
    private redisService: RedisService,
    private configService: ConfigService,
    private profileService: ProfileService,
    private verificationService: VerificationService,
    private geoIpContract: GeoIpContract,
    @Inject(forwardRef(() => DashboardGateway))
    private readonly dashboardGateway: DashboardGateway,
  ) {}

  async register(
    registerAuthDto: RegisterAuthDto,
    context: SessionRequestContext,
  ) {
    const { name, username, email, password, cpf } = registerAuthDto;

    const ticket = await this.redisService.get(
      RedisKeys.registrationVerified(email),
    );
    if (!ticket) {
      throw new BadRequestException('Confirme seu e-mail antes de continuar.');
    }

    const hashedCpf = hashData(cpf);

    await this.profileService.validateUsernameAvailability(username);

    const [usernameUser, cpfUser] = await Promise.all([
      this.usersRepository.findByUsername(username),
      this.usersRepository.findByCpfHash(hashedCpf),
    ]);

    if (usernameUser && usernameUser.email !== email) {
      throw new ConflictException('Nome de usuário já está em uso');
    }

    if (cpfUser && cpfUser.email !== email) {
      throw new ConflictException('CPF já está em uso');
    }

    const emailUser = await this.usersRepository.findByEmail(email);
    if (emailUser) {
      throw new ConflictException('E-mail já cadastrado.');
    }

    const user = await this.usersRepository.create({
      name,
      username,
      password: await this.generatePasswordHash(password),
      cpfHash: hashedCpf,
      cpf: encryptData(cpf),
      email,
      verifiedEmail: true,
    });

    await this.redisService.remove(RedisKeys.registrationVerified(email));

    return await this.createSession(user.id, context);
  }

  async registerInit(email: string) {
    const emailUser = await this.usersRepository.findByEmail(email);

    if (emailUser?.verifiedEmail) {
      throw new ConflictException('E-mail já cadastrado.');
    }

    await this.verificationService.sendVerificationOtp(email);

    return 'Verifique seu email e finalize o cadastro.';
  }

  validateUsernameAvailability(username: string) {
    return this.profileService.validateUsernameAvailability(username);
  }

  async login(loginAuthDto: LoginAuthDto, context: SessionRequestContext) {
    const { email, password } = loginAuthDto;

    const user = await this.usersRepository.findByEmail(email);

    const isPasswordValid = await this.comparePassword(
      password,
      user?.password ?? DUMMY_PASSWORD_HASH,
    );

    if (!user || !isPasswordValid)
      throw new UnauthorizedException('Credenciais inválidas.');

    if (!user.active) {
      await this.usersRepository.update(user.id, { active: true });
    }

    if (!user.verifiedEmail) {
      await this.verificationService.sendVerificationOtp(email);
      throw new UnauthorizedException(
        'Usuário não verificado, verifique seu email.',
      );
    }

    if (user.totpEnabled) {
      const nonce = crypto.randomUUID();
      await this.redisService.setWithExpire(
        RedisKeys.authPending2fa(nonce),
        REDIS_TTL.authPending2fa,
        { userId: user.id } satisfies Pending2fa,
      );
      return { requires2fa: true, nonce };
    }

    return await this.createSession(user.id, context, true);
  }

  async login2fa(login2faDto: Login2faDto, context: SessionRequestContext) {
    const { email, password, totp, nonce } = login2faDto;

    const user = await this.usersRepository.findByEmail(email);

    const isPasswordValid = await this.comparePassword(
      password,
      user?.password ?? DUMMY_PASSWORD_HASH,
    );

    if (!user || !isPasswordValid)
      throw new UnauthorizedException('Credenciais inválidas.');

    const pending = await this.redisService.get<Pending2fa>(
      RedisKeys.authPending2fa(nonce),
    );

    if (!pending)
      throw new UnauthorizedException('Sessão expirada. Faça login novamente.');

    if (pending.userId !== user.id) throw new UnauthorizedException();

    if (!user.totpEnabled || !user.totpSecret)
      throw new BadRequestException('2FA não ativo nesta conta');

    const secret = decryptData(user.totpSecret);

    const result = verifySync({ token: totp, secret });

    if (!result.valid) {
      const attempts = await this.redisService.incrementWithExpire(
        RedisKeys.authPending2faAttempts(nonce),
        REDIS_TTL.authPending2fa,
      );

      if (attempts >= MAX_TOTP_ATTEMPTS) {
        await this.redisService.remove(RedisKeys.authPending2fa(nonce));
        await this.redisService.remove(RedisKeys.authPending2faAttempts(nonce));
        throw new UnauthorizedException(
          'Muitas tentativas. Faça login novamente.',
        );
      }

      throw new UnauthorizedException('Código inválido');
    }

    await this.redisService.remove(RedisKeys.authPending2fa(nonce));
    await this.redisService.remove(RedisKeys.authPending2faAttempts(nonce));

    return await this.createSession(user.id, context, true);
  }

  async forgotPassword(forgotPasswordDto: ForgotPasswordDto) {
    const { email } = forgotPasswordDto;

    const responseMsg = `Um email foi enviado para ${email} com um link para alterar sua senha.`;

    const user = await this.usersRepository.findByEmail(email);
    if (!user) return responseMsg;

    const uuid = crypto.randomUUID();
    const hashedUUID = hashData(uuid);

    const expiresDate = new Date();
    expiresDate.setMinutes(expiresDate.getMinutes() + 15);

    await this.changePassRepository.replaceForUser(
      user.id,
      hashedUUID,
      expiresDate,
    );

    await this.emailService.sendEmail({
      to: email,
      subject: 'Esqueci a Senha',
      templateName: 'forgot-password',
      context: { link: `https://linkpix.com.br/forgot-password?token=${uuid}` },
      metadata: {},
    });

    return responseMsg;
  }

  async resetPassword(resetPassword: ResetPasswordDto) {
    const { newPassword, token } = resetPassword;
    const hashedToken = hashData(token);
    const now = new Date();

    if (!(await this.changePassRepository.existsValidToken(hashedToken, now))) {
      throw new BadRequestException(
        'Token inválido ou expirado, inicie o processo novamente',
      );
    }

    const hashedNewPassword = await this.generatePasswordHash(newPassword);
    const userId =
      await this.changePassRepository.consumeTokenAndUpdatePassword(
        hashedToken,
        now,
        hashedNewPassword,
      );

    if (!userId) {
      throw new BadRequestException(
        'Token inválido ou expirado, inicie o processo novamente',
      );
    }

    await this.killAllSessions(userId);

    return 'Senha alterada com sucesso!';
  }

  async verifyOtp(
    { otp, email }: VerifyOtpDto,
    context: SessionRequestContext,
  ) {
    const redisKey = RedisKeys.otpVerification(email);
    const otpData = await this.redisService.get<OtpData>(redisKey);
    const hashedOtp = hashData(otp);

    if (!otpData) {
      throw new BadRequestException('OTP expirado ou não encontrado');
    }

    const storedOtp = Buffer.from(otpData.otp, 'hex');
    const computedOtp = Buffer.from(hashedOtp, 'hex');
    const otpMatches =
      storedOtp.length === computedOtp.length &&
      crypto.timingSafeEqual(storedOtp, computedOtp);

    if (!otpMatches) {
      const attempts = await this.redisService.incrementWithExpire(
        RedisKeys.otpVerificationAttempts(email),
        REDIS_TTL.otpVerification,
      );

      if (attempts >= MAX_OTP_ATTEMPTS) {
        await this.redisService.remove(redisKey);
        await this.redisService.remove(
          RedisKeys.otpVerificationAttempts(email),
        );
        await this.verificationService.sendVerificationOtp(email);
        throw new BadRequestException(
          'Muitas tentativas. Um novo código foi enviado para seu email.',
        );
      }

      throw new BadRequestException('OTP inválido');
    }

    const user = await this.usersRepository.findByEmail(email);

    if (!user) {
      await this.redisService.remove(redisKey);
      await this.redisService.setWithExpire(
        RedisKeys.registrationVerified(email),
        REDIS_TTL.registrationVerified,
        { verifiedAt: new Date() },
      );
      return { requiresRegistrationCompletion: true };
    }

    const updatedUser = await this.usersRepository.update(user.id, {
      verifiedEmail: true,
    });

    await this.redisService.remove(redisKey);

    if (updatedUser.totpEnabled) {
      return { requiresLogin: true };
    }

    return await this.createSession(updatedUser.id, context, true);
  }

  async validateSessionToken(token: string) {
    let payload: SessionTokenPayload;
    try {
      payload = await this.jwtService.verifyAsync<SessionTokenPayload>(token);
    } catch {
      throw new UnauthorizedException();
    }

    if (!payload.sub || !payload.sid) throw new UnauthorizedException();

    const cached = this.sessionCache.get(payload.sid);
    if (cached) {
      if (cached.expiresAt > Date.now()) {
        return { user: cached.user, sid: payload.sid };
      }
      this.sessionCache.delete(payload.sid);
    }

    const rawSession = await this.redisService.get<unknown>(
      RedisKeys.session(payload.sid),
    );
    const session = normalizeStoredSession(rawSession);
    if (!session || session.userId !== payload.sub)
      throw new UnauthorizedException();

    const user = await this.usersRepository.findByIdForAuth(payload.sub);
    if (!user?.active) throw new UnauthorizedException();

    this.sessionCache.set(payload.sid, {
      user,
      expiresAt: Date.now() + SESSION_CACHE_TTL_MS,
    });

    return {
      user,
      sid: payload.sid,
    };
  }

  async logout(sid: string, userId: string) {
    this.sessionCache.delete(sid);
    this.disconnectSession(sid);
    await Promise.all([
      this.redisService.remove(RedisKeys.session(sid)),
      this.redisService.removeFromList(RedisKeys.userSessions(userId), sid),
    ]);
  }

  async listSessions(
    userId: string,
    currentSid: string,
  ): Promise<SessionListResult> {
    const sids = await this.redisService.getList(
      RedisKeys.userSessions(userId),
    );

    const entries = await Promise.all(
      sids.map(async (sid) => ({
        sid,
        session: normalizeStoredSession(
          await this.redisService.get<unknown>(RedisKeys.session(sid)),
        ),
      })),
    );

    const sessions: SessionListItem[] = [];
    const staleSids: string[] = [];
    let currentSession: StoredSession | null = null;

    for (const { sid, session } of entries) {
      if (!session || session.userId !== userId) {
        staleSids.push(sid);
        continue;
      }

      if (sid === currentSid) currentSession = session;

      sessions.push({
        id: sid,
        device: session.device,
        ip: session.ip,
        location: session.location,
        createdAt: session.createdAt,
        isCurrent: sid === currentSid,
      });
    }

    if (staleSids.length) {
      await Promise.allSettled(
        staleSids.map((sid) =>
          this.redisService.removeFromList(RedisKeys.userSessions(userId), sid),
        ),
      );
    }

    sessions.sort((a, b) => {
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
      const aTime = a.createdAt ? Date.parse(a.createdAt) : NaN;
      const bTime = b.createdAt ? Date.parse(b.createdAt) : NaN;
      const aValid = !Number.isNaN(aTime);
      const bValid = !Number.isNaN(bTime);
      if (aValid !== bValid) return aValid ? -1 : 1;
      if (aValid && bValid && aTime !== bTime) return bTime - aTime;
      return a.id.localeCompare(b.id);
    });

    const { canRevokeOthers, revokeAvailableAt } =
      this.getRevokeAvailability(currentSession);

    return { sessions, canRevokeOthers, revokeAvailableAt };
  }

  async revokeSession(
    userId: string,
    currentSid: string,
    targetSid: string,
    dto: RevokeSessionsDto,
  ) {
    if (targetSid === currentSid) {
      throw new BadRequestException(
        'Use o logout para encerrar a sessão atual.',
      );
    }

    await this.assertCanRevokeOthers(currentSid);
    await this.assertStepUp(userId, dto);

    const target = normalizeStoredSession(
      await this.redisService.get<unknown>(RedisKeys.session(targetSid)),
    );
    if (!target || target.userId !== userId) {
      throw new NotFoundException('Sessão não encontrada.');
    }

    this.sessionCache.delete(targetSid);
    this.disconnectSession(targetSid);
    await Promise.all([
      this.redisService.remove(RedisKeys.session(targetSid)),
      this.redisService.removeFromList(
        RedisKeys.userSessions(userId),
        targetSid,
      ),
    ]);

    return { message: 'Sessão encerrada com sucesso.' };
  }

  async revokeOtherSessions(
    userId: string,
    currentSid: string,
    dto: RevokeSessionsDto,
  ) {
    await this.assertCanRevokeOthers(currentSid);
    await this.assertStepUp(userId, dto);
    await this.killAllSessions(userId, currentSid);

    return { message: 'Outras sessões encerradas com sucesso.' };
  }

  private async assertCanRevokeOthers(currentSid: string): Promise<void> {
    const session = normalizeStoredSession(
      await this.redisService.get<unknown>(RedisKeys.session(currentSid)),
    );
    if (!session) throw new UnauthorizedException();

    if (!this.getRevokeAvailability(session).canRevokeOthers) {
      throw new ForbiddenException(REVOKE_TOO_EARLY_MESSAGE);
    }
  }

  private async assertStepUp(
    userId: string,
    dto: RevokeSessionsDto,
  ): Promise<void> {
    const fresh = await this.usersRepository.findById(userId);
    if (!fresh) throw new UnauthorizedException();
    await assertPasswordWithOptionalTotp(fresh, dto.password, dto.totp);
  }

  private getRevokeAvailability(session: StoredSession | null): {
    canRevokeOthers: boolean;
    revokeAvailableAt: string | null;
  } {
    if (!session) {
      return { canRevokeOthers: false, revokeAvailableAt: null };
    }

    const createdMs = session.createdAt ? Date.parse(session.createdAt) : NaN;
    if (Number.isNaN(createdMs)) {
      return { canRevokeOthers: true, revokeAvailableAt: null };
    }

    const availableAt = createdMs + MIN_SESSION_AGE_FOR_REVOKE_MS;
    if (Date.now() >= availableAt) {
      return { canRevokeOthers: true, revokeAvailableAt: null };
    }

    return {
      canRevokeOthers: false,
      revokeAvailableAt: new Date(availableAt).toISOString(),
    };
  }

  private async createSession(
    userId: string,
    context: SessionRequestContext,
    notify = false,
  ) {
    const sid = crypto.randomUUID();
    const days = Number(this.configService.get('JWT_EXPIRES_IN_DAYS'));
    const expiresIn = days * 24 * 60 * 60;
    const ip = normalizeIp(context.ip);
    const session: StoredSession = {
      userId,
      createdAt: new Date().toISOString(),
      ip,
      device: parseUserAgent(context.userAgent),
      location: await this.enrichContext(ip),
    };

    await Promise.all([
      this.redisService.setWithExpire(
        RedisKeys.session(sid),
        expiresIn,
        session,
      ),
      this.redisService.addToList(RedisKeys.userSessions(userId), sid),
      this.redisService.setExpire(RedisKeys.userSessions(userId), expiresIn),
    ]);

    if (notify) await this.notifyNewSession(userId, session);

    return await this.jwtService.signAsync({
      sub: userId,
      sid,
    });
  }

  private async enrichContext(ip: string | null): Promise<string | null> {
    if (!ip || isPrivateIp(ip)) return null;

    const cacheKey = RedisKeys.geoIp(ip);

    try {
      const cached = await this.redisService.get<unknown>(cacheKey);
      if (typeof cached === 'string' && cached) return cached;

      const geo = await this.geoIpContract.lookup(ip);
      const location = formatLocation(geo);

      if (location) {
        await this.redisService.setWithExpire(
          cacheKey,
          REDIS_TTL.geoIp,
          location,
        );
      }

      return location;
    } catch {
      return null;
    }
  }

  private async notifyNewSession(
    userId: string,
    session: StoredSession,
  ): Promise<void> {
    try {
      const user = await this.usersRepository.findById(userId);
      if (!user) return;

      await this.emailService.sendEmail({
        to: user.email,
        subject: 'Novo acesso à sua conta LinkPix',
        templateName: 'new-session',
        context: {
          device: session.device ?? 'Dispositivo não identificado',
          ip: session.ip ?? 'IP não identificado',
          location: session.location ?? 'Localização indisponível',
          dateTime: formatSessionDateTime(session.createdAt ?? new Date()),
          manageUrl: 'https://linkpix.com.br/conta',
        },
        metadata: {},
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Falha ao enfileirar e-mail de novo acesso: ${message}`);
    }
  }

  private disconnectSession(sid: string) {
    try {
      this.dashboardGateway.disconnectSession(sid);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `Falha ao desconectar socket da sessão ${sid}: ${message}`,
      );
    }
  }

  async killAllSessions(userId: string, exceptSid?: string) {
    const sessions = await this.redisService.getList(
      RedisKeys.userSessions(userId),
    );

    const sessionsToKill = sessions.filter((sid) => sid !== exceptSid);

    for (const sid of sessionsToKill) {
      this.sessionCache.delete(sid);
      this.disconnectSession(sid);
    }

    await Promise.all([
      ...sessionsToKill.map((sid) =>
        this.redisService.remove(RedisKeys.session(sid)),
      ),
      ...sessionsToKill.map((sid) =>
        this.redisService.removeFromList(RedisKeys.userSessions(userId), sid),
      ),
    ]);
  }

  private async generatePasswordHash(password: string) {
    return await bcrypt.hash(password, 12);
  }

  private async comparePassword(password: string, hash: string) {
    return await bcrypt.compare(password, hash);
  }
}
