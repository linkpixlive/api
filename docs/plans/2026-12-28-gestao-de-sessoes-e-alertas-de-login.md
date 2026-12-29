# Plano: dispositivos conectados, revogação de sessões e alerta de novo acesso

**Data:** 2026-12-28
**Status:** implementado (2026-12-29)
**Áreas:** `tipply-backend` (`auth`, `account`, `infra/geoip`, `infra/websocket`, `infra/redis`, `infra/queues/email`) e `linkpix-frontend` (`conta`, `account`, `api/modules`, `util/session.server.ts`, `privacidade`)

## Problema e objetivo

Hoje a sessão no Redis é só `auth:session:<sid> = userId`, sem dispositivo, IP, localização ou horário de criação. O usuário não vê onde está logado nem consegue encerrar uma sessão específica. Além disso:

- o botão **“Sair da conta”** do front (`routes/private/wallet.tsx`, intent `logout`) só limpa o cookie e **não chama `POST /auth/logout`** — a sessão continua viva no servidor;
- o cookie do front dura **7 dias**, mas a sessão no Redis/JWT dura `JWT_EXPIRES_IN_DAYS` (**20 dias** por padrão);
- o backend não resolve o IP real atrás do proxy (`trust proxy` adiado no audit) nem tem geolocalização;
- o WebSocket `/dashboard` valida a sessão só na conexão; um socket aberto continua recebendo eventos depois da revogação.

Objetivo: na página **Conta**, listar as sessões ativas do usuário com dispositivo, IP, localização aproximada e horário de login; permitir encerrar uma sessão específica ou todas as outras; enviar um e-mail a cada novo login; e proteger a revogação com uma trava de 24h + reautenticação.

## Decisões fechadas

| Tema | Decisão |
|---|---|
| Trava de 24h | A sessão **que pede a revogação** precisa ter **≥ 24h de criada**. Sessão nova não encerra outras; a própria sessão sempre pode fazer logout. |
| Alcance da trava | Só revogação explícita (`POST /account/sessions/:sid/revoke`) e `POST /auth/logout-all`. Troca de senha/e-mail e ativação de 2FA continuam imediatas (com step-up), como hoje. |
| Step-up | Encerrar outra(s) sessão(ões) exige **senha atual + TOTP** quando 2FA estiver ativo (`assertPasswordWithOptionalTotp`). |
| Ações na Conta | “Sair” por sessão (exceto a atual) **e** botão “Encerrar outras sessões” (preserva a atual). |
| E-mail de novo acesso | Enviado em `POST /auth/login`, `POST /auth/login-2fa` e no login automático de conta existente após `verify-otp`. **Não** enviado no cadastro (`register`). Sempre por login (sem cooldown de 24h). |
| Localização | API externa **ipwho.is** (HTTPS, sem chave, cidade/UF/país), atrás de um contrato `GeoIpContract`; timeout curto, cache no Redis, fallback “Localização indisponível”. |
| IP real | `TRUST_PROXY_HOPS` opcional e validado no env; aplicado no Express quando definido. Sem valor, mantém o comportamento atual. |
| WebSocket | Revogar uma sessão desconecta na hora os sockets `/dashboard` daquela sessão. |
| Retenção | Metadados só no Redis, com TTL da sessão; sem histórico no Postgres. Política de Privacidade atualizada nesta entrega. |
| Cookie | Alinhar o cookie do front a **20 dias** (mesmo padrão de `JWT_EXPIRES_IN_DAYS`). |

## Regras de comportamento

### Metadados da sessão (`auth:session:<sid>`)

Novo valor JSON (substitui o `userId` solto):

```ts
interface StoredSession {
  userId: string;
  createdAt: string; // ISO
  ip: string | null;
  device: string | null; // ex.: "Chrome no Windows" — nunca o User-Agent cru
  location: string | null; // ex.: "Sao Paulo, SP, Brasil"
}
```

- `createdAt` é o horário do login; não há `lastSeenAt`/rastreamento de atividade.
- Sessões antigas (valor JSON string = `userId`) continuam válidas e são normalizadas na leitura (`userId` + campos `null`). Nada de logout forçado no deploy.
- Sessão legada (`createdAt: null`) é tratada como **elegível** para a trava de 24h (o step-up continua obrigatório). Entram na lista como dispositivo/dados indisponíveis e expiram sozinhas em até 20 dias.
- `auth:user_sessions:<userId>` continua sendo o set de sids com TTL renovado a cada login.

### Listagem (`GET /account/sessions`)

- Lê o set `auth:user_sessions:<userId>`, busca cada `auth:session:<sid>` e ignora chaves expiradas/ausentes; sids órfãos podem ser removidos do set (best-effort).
- Ordenação: sessão atual primeiro, depois `createdAt` decrescente (legadas por último).
- Não expõe `userId` nem o User-Agent cru.

```json
{
  "sessions": [
    {
      "id": "uuid-do-sid",
      "device": "Chrome no Windows",
      "ip": "203.0.113.10",
      "location": "Sao Paulo, SP, Brasil",
      "createdAt": "2026-12-28T17:32:00.000Z",
      "isCurrent": true
    }
  ],
  "canRevokeOthers": false,
  "revokeAvailableAt": "2026-12-29T17:32:00.000Z"
}
```

- `revokeAvailableAt = createdAt + 24h` quando a sessão atual ainda está travada; `null` quando `canRevokeOthers` é `true` (inclui sessão atual legada).
- `createdAt` pode ser `null` em sessões legadas.

### Revogação

**`POST /account/sessions/:sid/revoke`** (body `{ password, totp? }`):

1. `sid === currentSid` → `400` (“Use o logout para encerrar a sessão atual.”).
2. Sessão atual tem `< 24h` → `403` “Por segurança, o gerenciamento de outras sessões fica disponível 24 horas após o login.”
3. Step-up com usuário fresco do banco (`findById`) + `assertPasswordWithOptionalTotp` → `401` genérico em falha.
4. Sessão alvo inexistente ou de outro usuário → `404` “Sessão não encontrada.” (não revelar existência).
5. Apaga `auth:session:<sid>`, remove o sid do set, limpa o `sessionCache` local e desconecta os sockets da sessão. Retorna `200 { message }`.

**`POST /auth/logout-all`** (body `{ password, totp? }` — **breaking change**: antes não tinha body):

1. Mesma trava de 24h + step-up acima.
2. `killAllSessions(userId, currentSid)` (remove todas exceto a atual, limpa cache e desconecta sockets). Idempotente; retorna `200 { message }`.

**`POST /auth/logout`** (inalterado, sem body): sempre permitido; apaga a sessão atual, remove do set, limpa cache e desconecta os sockets dela.

- `killAllSessions(userId, exceptSid?)` continua sendo a primitiva interna usada por troca de senha/e-mail, 2FA e desativação — essas ações **não** passam pela trava de 24h nem pelo novo step-up (decisão explícita). Agora também desconecta os sockets das sessões removidas.
- `revokeOtherSessions(userId, currentSid, dto)` é o método público separado que aplica trava + step-up e chama `killAllSessions`.
- Ambos os endpoints de revogação usam `@Throttle({ default: { limit: 10, ttl: 300000 } })`.

### E-mail de novo acesso

- Template novo `src/templates/emails/new-session.hbs`, `templateName: 'new-session'` no union de `email.type.ts`.
- Assunto: `Novo acesso à sua conta LinkPix`.
- Conteúdo: dispositivo, IP, localização aproximada, data/hora do login e aviso “Se não foi você, altere sua senha e encerre as sessões na página Conta” com link para `https://linkpix.com.br/conta`.
- Data/hora formatada em `America/Sao_Paulo` (`pt-BR`), ex.: `28/12/2026 às 14:32 (horário de Brasília)`.
- Fallbacks: `Dispositivo não identificado`, `IP não identificado`, `Localização indisponível`.
- Enfileirado via `EmailService.sendEmail` (BullMQ) depois de criar a sessão. **Falha ao enfileirar não derruba o login** (try/catch + log). Sem token nem segredo no e-mail.
- Disparado por `login`, `login2fa` e `verifyOtp` (conta existente que cria sessão); `register` cria a sessão com metadados mas não envia alerta.

### IP, dispositivo e localização

- Contexto da request (`ip`, `user-agent`) extraído no controller via helper (`req.ip` já resolvido pelo Express com `trust proxy`).
- `normalizeIp`: converte IPv4 mapeado (`::ffff:1.2.3.4` → `1.2.3.4`); IP privado/loopback não chama geolocalização.
- Dispositivo: parser próprio e pequeno de User-Agent (browser + SO → “Chrome no Windows”, “Safari no iPhone”, etc.); desconhecido → `null`. Sem nova dependência de UA parsing.
- `GeoIpContract.lookup(ip)` → `{ city, region, regionCode, country, countryCode } | null`; provider `IpWhoisService` chama `GET https://ipwho.is/{ip}` via `HttpService` com timeout de 1500ms, valida `success === true` e mapeia; qualquer erro/timeout → `null` (nunca lança, nunca bloqueia além do timeout).
- Cache: `RedisKeys.geoIp(ip) = geo:ip:<ip>`, TTL `REDIS_TTL.geoIp = 86400` (24h), só resultados não nulos. Nova chave documentada em `docs/data.md` e testada em `redis-keys.spec.ts`.
- Formatação `formatLocation`: partes disponíveis (`cidade, região, país`) unidas por vírgula, país localizado em pt-BR quando houver `countryCode`; vazio → `null`.

### WebSocket `/dashboard`

- `DashboardGateway.handleConnection` passa a usar `session.sid` (já retornado por `validateSessionToken`) e entra na room `session:<sid>` além da room do usuário.
- Novo método `disconnectSession(sid)` → `server.in('session:<sid>').disconnectSockets(true)` (no-op seguro se `server` não existir).
- `logout`, `killAllSessions` e revogação individual chamam `disconnectSession` para cada sid removido (best-effort; falha de socket não impede a revogação).
- `AuthService` injeta `DashboardGateway` via `forwardRef`; `AuthModule` importa `WebsocketModule` via `forwardRef` (mesmo padrão de `WidgetsModule ⇄ WebsocketModule`).

### Cookie e logout do front

- `util/session.server.ts`: `maxAge = 20 * 24 * 60 * 60` (comentário de uma linha: acompanhar `JWT_EXPIRES_IN_DAYS` padrão do backend; mudar um exige mudar o outro).
- Intent `logout` em `routes/private/wallet.tsx`: chamar `POST /auth/logout` (via `authApi.logout`) antes de limpar o cookie e redirecionar. Se a chamada falhar, limpar o cookie mesmo assim e registrar o erro; a sessão pode ficar listada até expirar/revogação manual.

### Página Conta (frontend)

- Seção **“Sessões ativas”** no `AccountPanel`, entre **Credenciais** e **Zona de risco**.
- Linha: dispositivo, chip “Este dispositivo” na atual, localização (ou “Localização indisponível”), IP, “Sessão iniciada em dd/mm/aaaa às hh:mm” (formatar em `America/Sao_Paulo` para evitar divergência SSR/cliente). Sessão legada sem dados: “Dispositivo não identificado” / “Dados de acesso indisponíveis”.
- Sessão atual não tem botão “Sair” (usa o logout do menu). Demais linhas têm “Sair”.
- Cabeçalho da seção tem **“Encerrar outras sessões”**, desabilitado quando não há outras sessões.
- Enquanto `canRevokeOthers === false`, todos os botões de revogação ficam desabilitados com aviso: “Por segurança, encerrar outras sessões fica disponível 24 horas após o login. Disponível em {data/hora}.” (reabilitar ao recarregar/revalidar após o horário).
- Modal de confirmação/step-up único (`RevokeSessionsModal`): senha atual + TOTP condicional quando `has2fa`, título/ação conforme alvo (sessão específica ou todas as outras), erro inline, toast e fechamento no sucesso. Lista é revalidada pelo loader após a action.
- Falha ao carregar sessões não vira lista vazia: mostrar erro inline na seção (com nova tentativa via reload), mantendo o resto da página funcional.

## API

| Método | Rota | Body | Resposta | Observações |
|---|---|---|---|---|
| `GET` | `/account/sessions` | — | `AccountSessionsEntity` | Sessão atual + metadados + `canRevokeOthers`/`revokeAvailableAt` |
| `POST` | `/account/sessions/:sid/revoke` | `{ password, totp? }` | `MessageDto` | `ParseUUIDPipe` no `sid`; 400/401/403/404/429 |
| `POST` | `/auth/logout-all` | `{ password, totp? }` | `MessageDto` | Mantém a sessão atual; step-up + trava de 24h; breaking change |
| `POST` | `/auth/logout` | — | inalterado | Sempre permitido; agora desconecta sockets |

`RevokeSessionsDto` (`modules/auth/dto/revoke-sessions.dto.ts`): `password` `@IsString @IsNotEmpty`; `totp` opcional `@IsString @Length(6,6)`. Entidades `AccountSessionEntity` e `AccountSessionsEntity` em `modules/account/entities/` com `@Exclude`/`@Expose` e `@ApiProperty`.

## Mudanças no backend (`tipply-backend`)

1. **`src/infra/redis/redis-keys.ts` + `redis-keys.spec.ts`**: builder `geoIp` e `REDIS_TTL.geoIp = 86400`.
2. **`src/modules/auth/`**
   - `auth.service.ts`: `StoredSession` + normalização de legado; `createSession(userId, context, notify?)` com contexto/geolocalização/metadados e enfileiramento do e-mail; validação `session.userId === payload.sub`; `logout`/`killAllSessions` desconectando sockets; `listSessions`, `revokeSession`, `revokeOtherSessions`, `assertCanRevokeOthers`, `enrichContext` (cache-aside geo) e `notifyNewSession`.
   - `auth.controller.ts`: `@Req()` em `register`, `login`, `login2fa`, `verifyOtp`; `logoutAll` recebe `@Body() dto: RevokeSessionsDto` e `@Throttle` próprio.
   - `auth.module.ts`: importa `GeoIpModule` e `forwardRef(() => WebsocketModule)`.
   - `dto/revoke-sessions.dto.ts` (novo).
   - Constante `MIN_SESSION_AGE_FOR_REVOKE_MS = 24 * 60 * 60 * 1000` em `common/constants/auth.constants.ts`.
3. **`src/modules/account/`**
   - `account.controller.ts`: `GET sessions` e `POST sessions/:sid/revoke` (com `@CurrentUser`, `@CurrentSid`, `@Throttle`, Swagger).
   - `account.service.ts`: delega listagem/revogação ao `AuthService` e monta as entities.
   - `entities/account-session.entity.ts` (novo).
4. **Contexto puro — `src/common/utils/session-context.util.ts` (novo) + spec**: `normalizeIp`, `isPrivateIp`, `parseUserAgent`, `formatSessionDateTime`, `formatLocation`.
5. **GeoIP — `src/infra/geoip/` (novo)**
   - `contract/geoip.contract.ts` (classe abstrata + tipo `GeoLocation`).
   - `ipwhois/ipwhois.service.ts` (provider via `HttpService`, timeout 1500ms, fail-open).
   - `geoip.module.ts` (importa `HttpModule`, provê `GeoIpContract` → `IpWhoisService`).
6. **WebSocket — `src/infra/websocket/`**: room por sid no `DashboardGateway`, `disconnectSession(sid)`; `websocket.module.ts` com `forwardRef(() => AuthModule)`.
7. **E-mail**: `src/templates/emails/new-session.hbs` (novo) e `email.type.ts` com `'new-session'`.
8. **Trust proxy**: `TRUST_PROXY_HOPS` em `env.validation.ts` (`@IsOptional @Type(() => Number) @IsInt @Min(0) @Max(10)`), `.env.example` comentado e `main.ts` (`NestExpressApplication`, `app.set('trust proxy', hops)` só quando definido).
9. **Docs**: `docs/data.md` (formato da sessão, `geoIp`, retenção), `docs/security.md` (metadados, regra 24h + step-up na tabela, `logout-all`, e-mail de login, `TRUST_PROXY_HOPS`, desconexão de sockets), `docs/realtime.md` (room por sid/desconexão), `CONTEXT.md` (linha de auth/account).

## Mudanças no frontend (`linkpix-frontend`)

1. **`app/util/session.server.ts`**: cookie `Max-Age` de 20 dias.
2. **`app/api/modules/auth.ts`**: `logout(token)` e `logoutAll(token, body)`.
3. **`app/routes/private/wallet.tsx`**: intent `logout` chama `authApi.logout(token)` antes de limpar o cookie.
4. **`app/api/modules/account-sessions.ts`** (novo): `listSessions`, `revokeSession(token, sid, body)` (POST `/account/sessions/:sid/revoke`), `revokeOtherSessions(token, body)` (POST `/auth/logout-all`); tipos de `api/generated/api-schema.d.ts`.
5. **`app/api/generated/api-schema.d.ts`**: regenerar com `pnpm update:apischema` após subir o backend.
6. **`app/validators/account-validator.ts`**: `revokeSessionsSchema` (`password` obrigatória, `totp` opcional com 6 dígitos quando enviado) e tipo inferido.
7. **`app/util/session-format.ts` (novo) + `session-format.test.ts`**: formatação de data em `America/Sao_Paulo` e regra de bloqueio/“disponível em” a partir de `canRevokeOthers`/`revokeAvailableAt`.
8. **`app/components/account/RevokeSessionsModal.tsx` (novo)**: modal RHF + zod (padrão de `ChangePasswordModal`), senha + TOTP condicional, fetcher com intent `revokeSession`/`revokeOthers`, hidden `sid` quando aplicável.
9. **`app/components/account/AccountPanel.tsx`**: seção “Sessões ativas” com os elementos descritos acima (tokens semânticos, ícones via `ui/Icon`, sem hex literal).
10. **`app/routes/private/conta.tsx`**: loader busca `getSettings` e `listSessions` em paralelo (erro de sessões vira `sessionsError` inline, não `FALLBACK`); novos intents `revokeSession` e `revokeOthers` com `safeParse`, chamando `accountSessionsApi`; estado do modal com alvo; revalidação automática do loader após sucesso.
11. **`app/routes/public/privacidade.tsx`**: incluir IP, localização aproximada, dispositivo/navegador e horários de acesso em “dados coletados”; finalidade de segurança/sessões/alertas em “como usamos”; menção a prestadores de e-mail e geolocalização por IP em “compartilhamento”; retenção enquanto a sessão estiver ativa (até 20 dias, removida ao encerrar/expirar).

## Testes e verificação

**Backend (`pnpm test`, `pnpm build`, `pnpm lint:ci`):**

- `session-context.util.spec.ts`: normalização de IPv4 mapeado/IP privado; UA (Chrome/Windows, Safari/iPhone, Firefox/Linux, vazio/desconhecido); data em `America/Sao_Paulo`; formatação de localização com campos parciais.
- `ipwhois.service.spec.ts`: resposta de sucesso mapeada; `success: false`, erro HTTP e timeout → `null`; IP privado não dispara HTTP.
- `redis-keys.spec.ts` e `env.validation.spec.ts`: `geoIp`/TTL e `TRUST_PROXY_HOPS` (válido, ausente, inválido).
- `auth.service.spec.ts` (atualizar mocks do construtor para geo + gateway):
  - validação aceita objeto novo e string legada; rejeita `userId` divergente;
  - `createSession` grava metadados, geo falho → `location: null`; e-mail enfileirado em login/2FA/verify-otp de conta existente e **não** em register; falha do e-mail não derruba o login;
  - trava de 24h: `<24h` → 403 antes do step-up; `≥24h` e legada → segue; senha/TOTP inválidos → 401 sem apagar nada;
  - revogação individual: apaga só o alvo, remove do set, invalida cache, desconecta socket; alvo de outro usuário/ausente → 404; alvo = atual → 400;
  - `revokeOtherSessions`: preserva a atual, remove as demais e desconecta os sockets delas; `killAllSessions` continua sem trava para fluxos internos;
  - `logout`: sempre permitido, remove sessão/current e desconecta socket;
  - listagem: ignora sids expirados, marca `isCurrent`, ordena e calcula `canRevokeOthers`/`revokeAvailableAt`; campos nulos em legadas.
- Smoke/e2e manual (ou e2e se viável): login em dois clientes → `GET /account/sessions` lista os dois com IP/UA; sessão nova recebe 403 ao tentar revogar; sessão com ≥24h (fake timers ou ajuste de `createdAt` no Redis de teste) recebe 401 sem step-up e 200 com step-up; socket `/dashboard` da sessão revogada é desconectado; `POST /auth/logout` some da lista; e-mail `new-session` é enfileirado (e enviado em ambiente com Resend).

**Frontend (`pnpm typecheck`, `pnpm build`, `pnpm vitest run`):**

- `session-format.test.ts` para data/bloqueio.
- Manual: Conta lista sessões, bloqueio de 24h visível/desabilitado, modal de senha (+ TOTP com 2FA), revogar uma, encerrar outras, “Sair da conta” realmente invalida no backend, falha de carregamento mostra erro inline, política de privacidade atualizada.

## Configuração de deploy

- `TRUST_PROXY_HOPS` é opcional: sem a variável o backend usa `trust proxy = 'loopback'` (cobre o proxy local do Render) e o IP/UA reais do navegador chegam pelo SSR do site via headers `X-Client-IP` e `User-Agent`. Definir `TRUST_PROXY_HOPS` só se houver mais saltos de proxy; valor acima do real permite spoof de `X-Forwarded-For`.
- Nenhuma chave nova de geolocalização (ipwho.is não exige chave). Sem migração de banco.
- Atualizar `api-schema.d.ts` no frontend depois do backend no ar.

## Ajustes pós-deploy (2026-12-29)

- Aviso da trava de 24h só aparece ao tentar encerrar uma sessão (toast), não fica fixo na seção; botões bloqueados usam `aria-disabled` com cursor `not-allowed`.
- IP `::1` e dispositivo/localização não identificados: login/cadastro/OTP rodam no SSR (Vercel), então o frontend repassa `X-Client-IP` e `User-Agent` do navegador; o backend prioriza `X-Client-IP` público e usa `trust proxy = 'loopback'` por padrão. Sessões antigas mantêm os metadados antigos até novo login.

## Ordem sugerida

1. Backend: utilitários de contexto/geoip + contrato/provider + chaves Redis/env/trust proxy.
2. Backend: metadados de sessão, listagem, trava de 24h, step-up, revogação individual/logout-all, desconexão de sockets e e-mail.
3. Backend: testes, docs e coleta do OpenAPI.
4. Frontend: schema, API modules, fix do logout, seção de sessões, modal, cookie 20d, privacidade e testes de util.
5. Validação ponta a ponta e configuração de `TRUST_PROXY_HOPS`.

## Fora de escopo / riscos residuais

- **Sem 2FA, a trava de 24h não cobre troca de senha/e-mail nem ativação de 2FA** (decisão explícita): quem tem a senha vazada ainda consegue encerrar as outras sessões por esses fluxos. Com 2FA ativo, o TOTP bloqueia. Follow-up possível: revisar a trava para essas ações ou exigir 2FA para elas.
- Não há histórico persistido, `lastSeenAt`/rastreamento de atividade, limite de sessões simultâneas, e-mail de revogação nem opt-out do alerta de login (e-mail transacional de segurança).
- Corrida entre login e `killAllSessions` (lead #3 do audit de 2026-11-07) permanece como está; a revogação individual não tem essa corrida.
- Desconexão de sockets via gateway cobre a instância única atual; com múltiplas réplicas seria necessário adapter Socket.IO/pub-sub.
- Sessões criadas antes do deploy ficam sem metadados por até 20 dias (legadas) e são consideradas elegíveis para a trava de 24h; o step-up continua obrigatório.
- ipwho.is é serviço gratuito sem SLA; falha/timeout degrada para “Localização indisponível” e não bloqueia login. O contrato `GeoIpContract` permite trocar de provedor depois.
- O cookie de 20 dias é uma constante no front; mudar `JWT_EXPIRES_IN_DAYS` no backend exige ajustar `session.server.ts`.
- Se `POST /auth/logout` falhar por indisponibilidade da API, o cookie local é limpo mas a sessão pode continuar ativa/listada até expirar.
