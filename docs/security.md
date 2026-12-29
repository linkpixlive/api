# Segurança

> Verificado contra o código em 2026-09-24.

## Variáveis de ambiente

- Validadas em `common/config/env.validation.ts` (class-validator) — o app não sobe se faltar/malformado. Lista canônica: `.env.example`.
- Acesso só via `ConfigService`; `process.env` apenas em bootstrap (`main.ts`, `app.module.ts`, PrismaService).
- Variável nova: adicionar em `env.validation.ts` + `.env` + `.env.example`.
- Formatos: `ENCRYPTION_KEY` 64 hex (AES-256); `JWT_SECRET` mínimo 32 caracteres; `EFI_CERTIFICATE_BASE64` base64; `JWT_EXPIRES_IN_DAYS` string numérica; `CORS_ORIGIN` origens separadas por vírgula (vazio = CORS desabilitado).
- `TRUST_PROXY_HOPS` (opcional, inteiro 0–10): quando definido, `main.ts` aplica `app.set('trust proxy', hops)` no Express para resolver o IP real em `req.ip` a partir do `X-Forwarded-For`. Sem a variável, `main.ts` usa `'loopback'` (confia no proxy local — no Render a conexão chega via `::1` — e resolve o IP pelo `X-Forwarded-For`); `0` desliga. Valor acima do número real de proxies confiáveis permite spoof de `X-Forwarded-For` (afeta apenas IP/geolocalização exibidos e alertados, não autorização). Além disso, `getSessionRequestContext` prioriza o header `X-Client-IP` quando contém IP público válido: o SSR do site (Vercel) encaminha o IP real do navegador (de `X-Forwarded-For`) e o `User-Agent` em `login`, `login-2fa`, `verify-otp` e `register`, pois o backend só enxerga o IP/UA do servidor do site. `X-Client-IP` é metadado de exibição/alerta (não usado em autorização nem rate limit) e pode ser forjado em chamada direta à API.

## Criptografia (`common/utils/crypto.util.ts`)

| Operação | Método | Uso |
|---|---|---|
| Reversível | AES-256-GCM (`encryptData`/`decryptData`, IV 12B + tag 16B) | CPF, chave Pix, segredo TOTP |
| Irreversível | sha256(valor + `ENCRYPTION_KEY`) (`hashData`) | `cpfHash`, unicidade de chave Pix, OTP, token de reset |
| Senha | bcrypt custo 12 | login, troca de senha |

- OTP e token de reset são **hasheados** antes de persistir; segredo TOTP **criptografado** em repouso (DB e Redis).
- `keyMasked` (`common/utils/mask.util.ts`) para exibição: `GET /pix-keys` devolve descriptografado, `GET /pix-keys/masked` só a máscara.

## Auth e sessões

- JWT: payload `{ sub, sid }` (sem claim de roles — autorização lê do banco via `AuthGuard`); secret `JWT_SECRET`; expiração `${JWT_EXPIRES_IN_DAYS}d`. `AuthService.validateSessionToken()` é compartilhado pelo `AuthGuard` HTTP e pelo handshake `/dashboard`: verifica assinatura, expiração, binding `session.userId === payload.sub` e `user.active`. A validação do WebSocket ocorre na conexão; sessões revogadas têm os sockets `/dashboard` da room `session:<sid>` desconectados na hora (`DashboardGateway.disconnectSession`, instância única; ver `docs/realtime.md`).
- **Sessão revogável**: `sid` (uuid) → `auth:session:<sid>` (Redis, TTL = dias do JWT) + set `auth:user_sessions:<userId>`. O valor guarda metadados JSON `StoredSession` (`userId`, `createdAt`, `ip`, `device`, `location`); sessões legadas (string `userId`) continuam válidas e são normalizadas na leitura (`createdAt: null`, elegíveis para a trava de 24h). Logout, confirmação de email, troca de senha, reset de senha, ativação do 2FA e desativação matam sessões; fluxo que preserva a atual usa `@CurrentSid()`.
- **Gerenciamento de sessões**: `GET /account/sessions` lista as sessões ativas do usuário (dispositivo, IP, localização aproximada, início, `isCurrent`, `canRevokeOthers`, `revokeAvailableAt`), sem expor `userId` nem User-Agent cru. `POST /account/sessions/:sid/revoke` e `POST /auth/logout-all` (body `{ password, totp? }`, **breaking change**) exigem que a sessão atuante tenha **≥ 24h** (`MIN_SESSION_AGE_FOR_REVOKE_MS`; 403 antes do step-up caso contrário; legadas elegíveis) e step-up com usuário fresco do banco (`assertPasswordWithOptionalTotp`: senha atual + TOTP se 2FA ativo). Alvo inexistente/de outro usuário → 404; alvo = sessão atual → 400; ambos com `@Throttle` 10/5min. `POST /auth/logout` (sem body) é sempre permitido. Troca de senha/e-mail, ativação de 2FA e desativação usam a primitiva interna `killAllSessions` e não passam pela trava.
- **Alerta de novo acesso**: `login`, `login-2fa` e `verify-otp` (conta existente) enfileiram o e-mail `new-session` (dispositivo, IP, localização aproximada ou fallbacks, data/hora em `America/Sao_Paulo`, link para `/conta`, sem token/segredo). `register` não envia. Falha ao enfileirar é logada e não derruba o login. Localização via ipwho.is (HTTPS, timeout 1,5s, fail-open → `null`), cache `geo:ip:<ip>` TTL 24h; IP privado/inválido não consulta o provedor. Metadados ficam apenas no Redis pelo TTL da sessão (sem histórico no Postgres).
- **Reset de senha**: token hasheado, TTL de 15 min, resposta uniforme (não revela existência de cadastro, sem metadados internos); link do e-mail aponta para `/forgot-password`. O consumo é atômico (apenas uma requisição pode usar o token) e qualquer troca de senha ou confirmação de e-mail invalida os tokens pendentes.
- Conta inativa reativa no login com credenciais válidas. Login e register não revelam existência de cadastro: login tem mensagem única "Credenciais inválidas" com bcrypt sempre executado (hash dummy quando o usuário não existe); register responde genericamente para e-mail já existente (reenvia o código apenas se o registro estiver pendente, sem sobrescrever os dados pendentes).
- **2FA**: login devolve `{ requires2fa: true, nonce }` (Redis 300s, one-shot); `POST /auth/login-2fa` revalida credenciais + TOTP (defesa contra nonce roubado). Setup exige a senha atual e mantém o segredo no Redis (`totp:setup`, criptografado) até o primeiro código confirmar; issuer "LinkPix". A ativação revoga todas as sessões exceto a atual. Desativar 2FA exige senha **e** código TOTP. `login-2fa` e `enable-2fa` contam tentativas (máx. 5) e invalidam o nonce/setup ao exceder. Sem backup codes (decisão de design).
- **Step-up**: reautenticação por ação, não por uniformly. Senha é sempre exigida; o TOTP soma quando o 2FA está ativo.

  | Ação | 2FA desligado | 2FA ativo |
  |---|---|---|
  | Solicitar saque | senha | senha + TOTP |
  | Trocar email (etapa 1) | senha | senha + TOTP |
  | Trocar senha | senha atual | senha atual + TOTP |
  | Desativar 2FA | — | senha + TOTP |
  | Desativar conta | senha | senha |
  | Iniciar setup do 2FA | senha | — |
  | Encerrar outra(s) sessão(ões) (`≥24h`) | senha | senha + TOTP |

  Implementado em `common/security/step-up.util.ts` por `assertPassword` (só senha) e `assertPasswordWithOptionalTotp` (senha sempre, TOTP se 2FA); `deactivateAccount` usa a primeira, as demais a segunda. A senha é o fator que o atacante normalmente não tem — o TOTP é phishable, então nunca substitui a senha, só a complementa. O step-up não é cacheado: cada ação acima pede as credenciais de novo.
- **Tentativas de OTP/TOTP**: contadores em chaves Redis próprias (`incrementWithExpire`, INCR atômico) com o mesmo TTL da pendência — `auth:pending_2fa_attempts`, `totp:setup_attempts`, `otp:verification_attempts`, `email:change:attempts`. Ler-modificar-escrever o payload da pendência seriaLost-update sob concorrência e o teto de tentativas não dispararia.
- **Alteração de email**: o endereço atual permanece verificado até a confirmação. `PATCH /account/email` cria uma pendência `email:change:<userId>` no Redis (OTP hasheado, 600s, contador atômico de tentativas) e preserva somente a sessão atual; `POST /account/email/verify` confere o OTP, persiste o novo endereço, invalida recovery tokens e só então remove a pendência.
- **OTP de email**: 6 dígitos, hash, 600s, cooldown 60s, comparação com `timingSafeEqual`, ≥5 erros invalidam; cron `auth-cleanup` (30min) apaga contas não verificadas há >15min.
- Decorators `@CurrentUser()` e `@CurrentSid()` para acesso ao request.

## Doações

- Destinatários inativos ou sem e-mail verificado são ocultados da descoberta pública e não podem receber novas doações; o pagamento de uma doação já criada continua elegível para crédito. O cleanup de contas não verificadas nunca remove usuários com doações, saques, transações ou chaves Pix.
- `amount` e os mínimos configuráveis são números finitos, com no máximo duas casas decimais, entre R$ 1,00 e R$ 999.999,99; entradas inválidas são rejeitadas antes da Efí.
- O valor validado é convertido uma vez para `Decimal` e essa representação segue até a persistência, confirmação do gateway e crédito do wallet.

## Rate limiting

- `ThrottlerGuard` global (**exceto em `development`**), storage Redis (`ThrottlerStorageRedisService`).
- `forRoot` (`app.module.ts`) define um único teto global: `default` sem nome (45/min — a base overridável). Apenas 1 bucket por request para poupar comandos de Redis no free tier (antes eram 3: `burst` 5/s e `long_term` 500/h, removidos em 2026-10).
- Regra específica de rota = **override no handler**: `@Throttle({ default: { limit, ttl } })`. Armadilha do v6: o nome citado no decorator **precisa** existir no `forRoot`, senão é no-op silencioso; e não existe opt-in — registrar um nome novo o aplica a todas as rotas (`@SkipThrottle` é a única exceção por rota). `POST /withdrawals` exige step-up e tem limite próprio de 5/5min para conter tentativas de TOTP. O step-up é avaliado **antes** da leitura de idempotência, então um replay não contorna o limite.
- WebSocket: sem throttling — o guard padrão é HTTP-only; throttle de mensagens exigiria um guard custom.

## Sanitização

- `@SanitizeHTML()` (xss.filterXSS) nos campos do doador (`name`, `message`); mensagem re-sanitizada ao montar o payload do overlay.

## Webhook Efí (`POST /webhook/pix`)

- Auth: query param `?hmac=` comparado a `EFI_WEBHOOK_SECRET` com `timingSafeEqual` (segredo compartilhado estático, **não** HMAC do body — é o formato que a Efí suporta: ela só ecoa a string cadastrada na URL).
- Cadastro na Efí: registrar a URL **base** `https://<api>/webhook?hmac=<segredo>` via `PUT /v2/webhook` — a Efí anexa `/pix` sozinha e chama `POST .../webhook/pix?hmac=<segredo>`. Se cadastrar a URL cheia (`.../webhook/pix?hmac=...`), adicionar `&ignorar=` ao fim para não duplicar o `/pix`.
- Segredo em query string pode vazar em logs/proxies — rotação manual; mTLS/IP allowlist como mitigação (follow-up de infra, ver auditorias de withdrawals).
- Batch máximo 5; roteia: `gnExtras.idEnvio` → saque; senão `txid` → doação (enfileira se `pending` ou `expired`; a Efí ainda confirma status e valor).

## Gateway Efí

- Toda interação gera `GatewayResponse` (auditoria) via `GatewayResponseRepository`.
- Token OAuth cacheado em memória com margem de 60s; mapping de status centralizado em `EfiService.getPixStatus` — nunca mapear status em services.
- Em `development`, o destino do saque é forçado para `efipay@sejaefi.com.br`.

## Dados sensíveis

- Nunca logar ou retornar CPF, hash de senha, chaves ou tokens. `request['user']` é `AuthenticatedUser` (sem segredos, via `UsersRepository.findByIdForAuth`); step-up sensível (troca de email/senha, desativação, 2FA, saque) sempre re-busca a linha completa via `findById` na hora da ação. `SafeUser` é o tipo público do `GET /auth/me` — não adicionar segredos a ele.
- Logs não devem conter nome/mensagem de doadores, palavras bloqueadas, respostas completas de provedores externos, credenciais ou query strings com segredos.
