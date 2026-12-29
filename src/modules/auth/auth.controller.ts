import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
} from '@nestjs/common';
import {
  ApiExtraModels,
  ApiOperation,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { CurrentSid } from 'src/common/decorators/current-sid.decorator';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import { Public } from 'src/common/decorators/isPublic';
import { MessageDto } from 'src/common/dto/message.dto';
import { getSessionRequestContext } from 'src/common/utils/session-context.util';
import { AuthService } from './auth.service';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { Login2faDto } from './dto/login-2fa.dto';
import { LoginAuthDto } from './dto/login-auth.dto';
import { Pending2faDto } from './dto/pending-2fa.dto';
import { RegisterInitDto } from './dto/register-init.dto';
import { RegistrationPendingDto } from './dto/registration-pending.dto';
import { RegisterAuthDto } from './dto/register-auth.dto';
import { RevokeSessionsDto } from './dto/revoke-sessions.dto';
import { ValidateUsernameDto } from './dto/validate-username.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { VerifyOtpDto } from './dto/verify-otp.dto';
import { SafeUser } from './entities/safe-user.entity';
import type { AuthenticatedUser } from './types/authenticated-user';

@ApiTags('Auth')
@ApiExtraModels(Pending2faDto, RegistrationPendingDto)
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Public()
  @Post('register/init')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Iniciar cadastro: valida o e-mail e envia o código de verificação',
  })
  @ApiResponse({
    status: 200,
    type: String,
    description: 'Código de verificação enviado para o e-mail.',
  })
  @ApiResponse({
    status: 400,
    description: 'E-mail inválido ou cooldown de reenvio ativo (60s).',
  })
  @ApiResponse({
    status: 409,
    description: 'E-mail já cadastrado em conta verificada.',
  })
  @ApiResponse({
    status: 429,
    description: 'Muitas solicitações.',
  })
  @Throttle({
    default: { limit: 3, ttl: 900000 },
  })
  registerInit(@Body() registerInitDto: RegisterInitDto) {
    return this.authService.registerInit(registerInitDto.email);
  }

  @Public()
  @Post('register')
  @ApiOperation({
    summary:
      'Concluir cadastro: exige e-mail confirmado e retorna o JWT da sessão',
  })
  @ApiResponse({
    status: 201,
    type: String,
    description:
      'Usuário criado com e-mail verificado. Retorna o JWT da sessão (login automático).',
  })
  @ApiResponse({
    status: 400,
    description:
      'E-mail não confirmado (ticket ausente/expirado), dados inválidos ou username indisponível.',
  })
  @ApiResponse({
    status: 409,
    description: 'E-mail, username ou CPF já em uso.',
  })
  @ApiResponse({
    status: 429,
    description: 'Muitas solicitações.',
  })
  @Throttle({
    default: { limit: 3, ttl: 900000 },
  })
  register(@Body() registerAuthDto: RegisterAuthDto, @Req() request: Request) {
    return this.authService.register(
      registerAuthDto,
      getSessionRequestContext(request),
    );
  }

  @Public()
  @Post('validate-username')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Validar disponibilidade de nome de usuÃ¡rio' })
  @ApiResponse({
    status: 200,
    description: 'Nome de usuÃ¡rio disponÃ­vel.',
    schema: { type: 'object', properties: { available: { type: 'boolean' } } },
  })
  @ApiResponse({
    status: 400,
    description: 'Nome de usuÃ¡rio invÃ¡lido, em uso ou bloqueado.',
  })
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  async validateUsername(@Body() { username }: ValidateUsernameDto) {
    await this.authService.validateUsernameAvailability(username);
    return { available: true };
  }

  @Public()
  @Post('login')
  @ApiOperation({ summary: 'Autenticar usuário' })
  @ApiResponse({
    status: 200,
    description:
      'Usuário autenticado com sucesso. Retorna o JWT da sessão ou { requires2fa, nonce } quando a conta tem 2FA.',
    schema: {
      oneOf: [{ type: 'string' }, { $ref: getSchemaPath(Pending2faDto) }],
    },
  })
  @ApiResponse({
    status: 401,
    description: 'Credenciais inválidas.',
  })
  @ApiResponse({
    status: 429,
    description: 'Muitas solicitações.',
  })
  @Throttle({
    default: { limit: 10, ttl: 300000 },
  })
  login(@Body() loginAuthDto: LoginAuthDto, @Req() request: Request) {
    return this.authService.login(
      loginAuthDto,
      getSessionRequestContext(request),
    );
  }

  @Public()
  @Post('login-2fa')
  @ApiOperation({ summary: 'Autenticar usuário com segundo fator (2FA)' })
  @ApiResponse({
    status: 200,
    type: String,
    description: 'Usuário autenticado com sucesso.',
  })
  @ApiResponse({
    status: 401,
    description: 'Credenciais inválidas, código inválido ou nonce expirado.',
  })
  @ApiResponse({
    status: 400,
    description: '2FA não ativo nesta conta.',
  })
  @ApiResponse({
    status: 429,
    description: 'Muitas solicitações.',
  })
  @Throttle({
    default: { limit: 10, ttl: 300000 },
  })
  login2fa(@Body() login2faDto: Login2faDto, @Req() request: Request) {
    return this.authService.login2fa(
      login2faDto,
      getSessionRequestContext(request),
    );
  }

  @Public()
  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Esqueci a senha' })
  @ApiResponse({
    status: 200,
    type: String,
    description: 'Email com link de redefinição de senha enviado com sucesso.',
  })
  @ApiResponse({
    status: 400,
    description: 'Dados inválidos (formato de email, etc).',
  })
  @ApiResponse({
    status: 401,
    description: 'Credenciais inválidas (email não encontrado, etc).',
  })
  @ApiResponse({
    status: 429,
    description: 'Muitas solicitações.',
  })
  @Throttle({
    default: { limit: 4, ttl: 900000 },
  })
  forgotPassword(@Body() forgotPasswordDto: ForgotPasswordDto) {
    return this.authService.forgotPassword(forgotPasswordDto);
  }

  @Public()
  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Alterar senha' })
  @ApiResponse({
    status: 200,
    type: String,
    description: 'Senha alterada com sucesso.',
  })
  @ApiResponse({
    status: 400,
    description: 'Dados inválidos (formato de senha, etc).',
  })
  @ApiResponse({
    status: 401,
    description: 'Credenciais inválidas (token expirado, já utilizado, etc).',
  })
  @ApiResponse({
    status: 429,
    description: 'Muitas solicitações.',
  })
  @Throttle({
    default: { limit: 4, ttl: 900000 },
  })
  resetPassword(@Body() resetPasswordDto: ResetPasswordDto) {
    return this.authService.resetPassword(resetPasswordDto);
  }

  @Public()
  @Post('verify-otp')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verificar OTP' })
  @ApiResponse({
    status: 200,
    description:
      'OTP verificado. Retorna o JWT (conta existente), { requiresRegistrationCompletion: true } (e-mail novo confirmado: concluir cadastro) ou { requiresLogin: true } (conta com 2FA).',
    schema: {
      oneOf: [
        { type: 'string' },
        { $ref: getSchemaPath(Pending2faDto) },
        { $ref: getSchemaPath(RegistrationPendingDto) },
      ],
    },
  })
  @ApiResponse({
    status: 400,
    description: 'Dados inválidos (formato de OTP, etc).',
  })
  @ApiResponse({
    status: 401,
    description: 'Credenciais inválidas (OTP expirado, já utilizado, etc).',
  })
  @ApiResponse({
    status: 429,
    description: 'Muitas solicitações.',
  })
  @Throttle({
    default: { limit: 4, ttl: 900000 },
  })
  verifyOtp(@Body() verifyOtpDto: VerifyOtpDto, @Req() request: Request) {
    return this.authService.verifyOtp(
      verifyOtpDto,
      getSessionRequestContext(request),
    );
  }

  @Get('me')
  @ApiOperation({ summary: 'Dados do usuário autenticado' })
  @ApiResponse({
    status: 200,
    description: 'Usuário autenticado recuperado com sucesso.',
    type: SafeUser,
  })
  me(@CurrentUser() user: AuthenticatedUser) {
    return SafeUser.fromPrisma(user);
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Sair da sessão atual' })
  @ApiResponse({ status: 200, description: 'Sessão encerrada com sucesso.' })
  logout(@CurrentSid() sid: string, @CurrentUser() user: AuthenticatedUser) {
    return this.authService.logout(sid, user.id);
  }

  @Post('logout-all')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Encerrar todas as outras sessões' })
  @ApiResponse({
    status: 200,
    type: MessageDto,
    description: 'Outras sessões encerradas; a sessão atual foi mantida.',
  })
  @ApiResponse({ status: 400, description: 'Dados inválidos.' })
  @ApiResponse({
    status: 401,
    description: 'Reautenticação inválida.',
  })
  @ApiResponse({
    status: 403,
    description:
      'Sessão atual com menos de 24 horas: gerenciamento de outras sessões indisponível.',
  })
  @ApiResponse({ status: 429, description: 'Muitas solicitações.' })
  @Throttle({ default: { limit: 10, ttl: 300000 } })
  logoutAll(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentSid() sid: string,
    @Body() dto: RevokeSessionsDto,
  ) {
    return this.authService.revokeOtherSessions(user.id, sid, dto);
  }
}
