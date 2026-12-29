# Realtime — Filas, WebSocket, TTS

> Verificado contra o código em 2026-09-23.

## BullMQ

- Conexão global via `REDIS_URL` (`BullModule.forRoot`); filas em `infra/queues/<dominio>/`; processor `@Processor('...') extends WorkerHost`.
- `defaultJobOptions` (todas as filas): `attempts: 3`, backoff exponencial 5s, `removeOnComplete: true`, `removeOnFail: 100`.
- Erro no processor: loga e **re-lança** para erros transitórios (Efí/rede/TTS/R2) — o retry é do BullMQ. Casos definitivos (doação já paga) são resolvidos no processor **sem rethrow**.
- Nomes de fila e job em kebab-case.
- **Workers dormem quando não há trabalho** (`infra/queues/sleep-on-idle.ts`): boot já nasce pausado e volta a dormir 10min após `drained` (o timer nunca pausa com retry agendado — `getJobCounts` 'wait'/'delayed' guard). **Contrato obrigatório ao enfileirar**: chamar `wake(worker)` antes de `add()`/`retry()` (`EmailService.sendEmail` e `DonationsQueueService.sendDonation` já fazem). Motivo: worker BullMQ ocioso emite script de `moveToActive` + `BZPOPMIN` a cada ~5s e no Upstash cada command é cobrado; `pause`/`resume` são flags locais — zero commands (verificado no bullmq 5.70.1).

| Fila | Job | Produtor |
|---|---|---|
| `donations-queue` | `send-donation` | webhook Efí (doação `pending/expired`) e cron de expiração (vencida que a Efí confirma paga). Options próprias: `attempts: 4`, backoff exponencial 30s |
| email | `send-email` | auth/account (verificação, reset, alerta `new-session` em novo login) |

## Pipeline `donations-queue` (processor)

1. Carrega doação — aceita `pending` ou `expired`; inexistente falha; já `paid`/`displayed` loga e **conclui com sucesso** (idempotência de retry).
2. `gateway.getPixStatus` — exige `PAID` e valor igual (compara com `Decimal`).
3. Carrega user + donationSettings + widget overlay ativo (`UsersRepository.findByIdWithConfig`) — overlay é **opcional**: streamer sem widget ativo segue o pipeline (o TTS usa `speakNameAmount: true` como padrão).
4. TTS (best-effort): **pulado** quando `messageType === 'audio'` e `voiceUrl` já está preenchido (voz gravada na submissão) — o áudio gravado é preservado como está, sem prefixo de nome/valor. Caso contrário usa `donation.message` (texto final, já moderado na submissão) com prefixo opcional `"<nome> mandou R$<valor>: "` (se `speakNameAmount` do widget); voz do `voiceId` da doação roteada por `voice.provider` (`SpeechService`: `google` → Google/MP3, demais → Gradium/WAV; texto vazio pula o TTS). Falha de TTS/upload gera `warn` e credita **sem áudio** (`voiceUrl` null) — pagamento confirmado nunca fica sem crédito por falha de áudio.
5. Upload R2 com chave `tts/<username>-<donationId>.wav` — no DB vai só a chave; URL = `BUCKET_URL/<key>` montada em runtime. `processDonation` nunca sobrescreve `voiceUrl` existente com null.
6. `DonationsRepository.processDonation` (tx: `paid` + crédito no ledger — a mensagem já nasce preenchida na criação).
7. Dashboard gateway emite `donation:created`; `OverlayService.handleNewDonation` enfileira o alerta — sem widget configurado ou com overlay offline, a doação segue paga/creditada e a etapa é apenas pulada.

## Doação com voz gravada (`POST /donations/donation/voice`)

Fluxo público multipart (`audio` = WAV PCM mono 16 kHz 16 bits, limite 2 MiB; `name?`, `amount`, `username`) executado **antes de gerar o Pix** (`DonationsService.voiceDonation`):

1. Valida usuário/configurações, `voiceRecordingEnabled`, áudio (header/duração via `parseVoiceWav`), duração ≤ `maxVoiceDuration` e valor ≥ `minAudioAmount`.
2. `AiContract.transcribeAudio(audio, 'audio/wav')` (Gemini, timeout curto). Falha ou transcrição vazia → `null` (não bloqueia).
3. Modera nome + transcrição (`transcript ?? ''`); bloqueio não sobe áudio nem cria Pix.
4. Mensagem final = transcrição sanitizada ou fallback `"Mensagem de voz"`.
5. Upload R2 em `tts/<username>-<id>.wav` com `id` pré-gerado (`randomUUID`); falha → 503 sem Pix.
6. `generatePix` e criação da doação com `messageType = 'audio'`, `voiceId = null` e `voiceUrl` já preenchido. O processor pula o TTS (item 4 do pipeline) e só credita/exibe.

Privacidade: `GET /donations/donation/:id` só devolve `message` quando o status é `paid`/`displayed`; antes disso a transcrição não é exposta ao doador. Sem limpeza manual de áudios não pagos — o lifecycle de 30 dias do R2 remove `tts/` junto com os TTS.

## Moderação de mensagens (submissão da doação)

Acontece **antes de gerar o QRCode** (`DonationsService.donation()`), não na fila — rejeição nunca cria cobrança Efí e o texto gravado já é o final (TTS/overlay não re-moderam). Detalhes e decisões em `docs/plans/2026-09-15-ai-moderation-filters.md`.

- Toggle mestre `aiModeration` em `DonationSettings` (**default off**): off = fluxo sem IA.
- `filterSpam` (não-bloqueante): sanitização determinística (`src/common/utils/spam-sanitizer.util.ts`) — runs de caractere >5→5, fragmento repetido 3+×→2×, mash de teclado truncado; aplica em `name` e `message`.
- Palavras isoladas de `customRules`: match determinístico com normalização (acento, leet, letras repetidas, separadores — `src/common/utils/custom-rules.util.ts`); hit bloqueia sem chamar a IA.
- `filterProfanity`/`filterHateSpeech`/regras contextuais de `customRules`: `AiContract.moderate()` (Gemini 2.5 Flash, temp 0, resposta JSON, timeout 3s) avalia nome+mensagem juntos, tolerando palavrão leve/zoeira de live.
- Bloqueio: `BadRequestException` **genérica** (sem revelar categoria/palavra) + log estruturado. Falha/timeout da IA: **fail-open** (doação passa) + log.

## Cron de expiração (`DonationsService.expireOverdueDonations`, 5min)

O webhook consumido é só de **Pix recebido** — expiração não dispara evento, e cobrança vencida segue `ATIVA` na Efí (não há status EXPIRADA na cob v2). A expiração é decisão local via `expiredAt`:

- Vencidas há +48h → `expired` direto, sem consulta.
- Vencidas há 5min–48h → consulta `getPixStatus`: `CONCLUIDA` → reenfileira como pagamento (webhook perdido); `ATIVA` → `expired`; **erro de consulta → adia para o próximo tick** (400 transitório já atingiu cobrança paga — nunca expirar por falha de consulta).

Detalhes e decisão em `docs/plans/2026-09-05-donation-expiry-and-retry.md`.

## email-queue

Templates Handlebars: `src/templates/emails/*.hbs` (`verify-email`, `forgot-password`, `new-session`), copiados na build (assets do `nest-cli.json`) para `dist/templates/emails/` — o processor lê por `__dirname` (a imagem Docker de produção não tem `src/`). Envio via Resend (`RESEND_API_KEY`, `EMAIL_FROM_ADDRESS`): o SDK nunca lança — erro chega em `{error}` e o processor **relança**, então rejeição da API vira retry visível no log (não passa mais despercebida).

## WebSocket (Socket.IO)

Emitir de processors/serviços de domínio — nunca de controllers HTTP. Eventos em `snake_case`; sem throttling de WS (o ThrottlerGuard padrão é HTTP-only — throttle de mensagens exigiria guard custom).

| Gateway | Namespace | Auth na conexão | Sala | Emite | Escuta |
|---|---|---|---|---|---|
| `OverlayGateway` | `/overlay` | `query.token` validado no DB (widget `overlay` ativo) | `token` | `new_donation`, `skip_alert`, `pause_alerts`, `resume_alerts`, `clear_alerts`, `settings_updated` | `alert_finished`, `heartbeat_pulse` |
| `DashboardGateway` | `/dashboard` | `handshake.auth.token` com assinatura, expiração, sessão Redis e usuário ativo validados na conexão | `userId` e `session:<sid>` | `queue_sync`, `overlay_status`, `donation:created`, `donation:updated` | — |

- **Revogação de sessão**: `DashboardGateway.disconnectSession(sid)` executa `server.in('session:<sid>').disconnectSockets(true)` (no-op se o servidor não estiver inicializado). `logout`, `killAllSessions` e a revogação individual chamam o método para cada sid removido (best-effort). Cobre a instância única atual; múltiplas réplicas exigiriam adapter Socket.IO/pub-sub.

## Motor da fila de alertas (`modules/widgets/overlay.service.ts`)

- **Enfileirar**: só se overlay online (`overlay:<token>`); `RPUSH` do id; sincroniza dashboard; tenta despachar.
- **Dispatch gate** (`dispatchIfReady`): widget ativo + não pausado + `overlay:current` inexistente (claim via `setIfNotExists`). Se perder a corrida, o id volta pro início da fila (`LPUSH`).
- **`dispatchNextAlert`**: `LPOP`; `test-<uuid>` vira payload sintético em memória (nome LinkPix, R$8,43); id sem doação no DB é descartado silenciosamente (self-healing).
- **`alert_finished`**: exige que o ID enviado seja o `overlay:current` do token; doações reais usam update condicional por `id + userId + status paid/displayed`; o compare-and-delete do current só avança a fila para o handler vencedor. IDs stale/cross-owner são no-op.
- **Pausa** (`POST /overlay/toggle-pause`): persiste `settings.isPaused`, emite `pause_alerts`, limpa `overlay:current`. Retomar: `resume_alerts` + `dispatchIfReady`.
- **PUT `/widgets/overlay`**: substitui o objeto inteiro, mas preserva `isPaused` (pausa é só via `toggle-pause`; o pipe rejeita o campo com 400) e emite `settings_updated` para o OBS aplicar volume/audioOnly/narrador sem reconnect.
- **Skip**: emite `skip_alert`, limpa `overlay:current`; pausado → descarta o próximo da cabeça; ativo → `dispatchNextAlert`. Skip nunca despausa.
- **Extras**: `DELETE /overlay/queue` (limpa tudo), `DELETE /overlay/queue/:donationId`, `POST /overlay/replay/:donationId` (RPUSH + dispatch), `POST /overlay/test` (enfileira `test-<uuid>`).
- **Reconexão**: revalida token como widget `overlay` ativo, liga online flag, socket dá `join` na sala **antes** de qualquer emit, reemite payload de `overlay:current`, dispara `dispatchIfReady` (autoplay da fila pendente se despausado e sem current) e `queue_sync`.
- **`queue_sync`** espelha a ordem: posição 0 = em exibição (`isCurrent: true`), resto na ordem do Redis; toda dispatch (mesmo fila vazia) reemite o snapshot.
