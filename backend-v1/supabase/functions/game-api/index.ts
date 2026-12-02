import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2.91.0'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, x-client-info, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json; charset=utf-8',
}

const COLUMN_LABELS = ['А', 'Б', 'В', 'Г', 'Д', 'Е', 'Ж', 'З', 'И', 'К'] as const
const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

type JsonObject = Record<string, unknown>
type Action =
  | 'create-game'
  | 'join-game'
  | 'get-game-state'
  | 'touch-session'
  | 'place-fleet'
  | 'confirm-fleet'
  | 'start-game'
  | 'fire-shot'
  | 'judge-answer'
  | 'pause-game'
  | 'resume-game'
  | 'undo-last-judgment'
  | 'finish-game'

class ApiError extends Error {
  status: number
  code: string
  details?: unknown
  constructor(code: string, message: string, status = 400, details?: unknown) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.status = status
    this.details = details
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: corsHeaders })
}

function requireString(value: unknown, field: string, maxLength = 500): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maxLength) {
    throw new ApiError('INVALID_INPUT', `Поле ${field} заполнено некорректно.`, 400)
  }
  return value.trim()
}

function requireUuid(value: unknown, field: string): string {
  const text = requireString(value, field, 64)
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(text)) {
    throw new ApiError('INVALID_INPUT', `Поле ${field} должно содержать UUID.`, 400)
  }
  return text
}

function requireInt(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new ApiError('INVALID_INPUT', `Поле ${field} должно быть целым числом от ${min} до ${max}.`, 400)
  }
  return value
}

function getKeyFromDefaultSecret(name: string): string {
  const raw = Deno.env.get(name)
  if (!raw) throw new ApiError('SERVER_CONFIG', `На сервере не настроен параметр ${name}.`, 500)
  let parsed: Record<string, string>
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new ApiError('SERVER_CONFIG', `Параметр ${name} имеет неверный формат.`, 500)
  }
  const key = parsed.default
  if (typeof key !== 'string' || key.length < 10) {
    throw new ApiError('SERVER_CONFIG', `В ${name} отсутствует ключ default.`, 500)
  }
  return key
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function deterministicInviteToken(secret: string, actorId: string, key: string, slot: string): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const signature = await crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(`${actorId}:${key}:${slot}`))
  return `v1.${toBase64Url(new Uint8Array(signature))}`
}

function generateRoomCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6))
  return [...bytes].map((byte) => ROOM_ALPHABET[byte % ROOM_ALPHABET.length]).join('')
}

function formatCoordinate(rowNo: number, colNo: number): string {
  return `${COLUMN_LABELS[colNo - 1]}${rowNo}`
}

function mapDatabaseError(message: string): ApiError {
  const code = (message || 'INTERNAL_ERROR').split(/[\s:]/, 1)[0].replaceAll('"', '')
  const map: Record<string, { status: number; message: string }> = {
    INVALID_INPUT: { status: 400, message: 'Проверьте переданные данные.' },
    INVALID_INVITE: { status: 400, message: 'Код приглашения имеет неверный формат.' },
    INVITE_INVALID_OR_EXPIRED: { status: 403, message: 'Приглашение недействительно или срок его действия истёк.' },
    INVITE_ROLE_MISMATCH: { status: 403, message: 'Это приглашение предназначено для другой роли.' },
    INVITE_ALREADY_USED: { status: 409, message: 'Приглашение уже использовано другим участником.' },
    ROLE_SLOT_ALREADY_OCCUPIED: { status: 409, message: 'Это место в игровой комнате уже занято.' },
    GAME_NOT_JOINABLE: { status: 409, message: 'К этой игре больше нельзя присоединиться.' },
    GAME_ALREADY_STARTED: { status: 409, message: 'Игра уже началась.' },
    GAME_NOT_FOUND: { status: 404, message: 'Игровая комната не найдена.' },
    GAME_NOT_READY: { status: 409, message: 'Обе команды ещё не готовы к началу игры.' },
    GAME_NOT_ACTIVE: { status: 409, message: 'Сейчас игра не принимает игровые действия.' },
    GAME_PAUSED: { status: 409, message: 'Игра приостановлена ведущим.' },
    NOT_YOUR_TURN: { status: 409, message: 'Сейчас ход другой команды.' },
    ANSWER_PENDING: { status: 409, message: 'Сначала необходимо проверить предыдущий вопрос.' },
    COORDINATE_ALREADY_USED: { status: 409, message: 'Эта координата уже проверена.' },
    INVALID_COORDINATE: { status: 400, message: 'Координата находится за пределами игрового поля.' },
    FLEET_INVALID: { status: 409, message: 'Расстановка флота не соответствует правилам.' },
    FLEET_OUT_OF_BOUNDS: { status: 409, message: 'Один из кораблей выходит за границы поля.' },
    FLEET_SHIPS_TOUCH: { status: 409, message: 'Корабли не должны соприкасаться, в том числе углами.' },
    PLACEMENT_LOCKED: { status: 409, message: 'Расстановка уже закрыта.' },
    INVALID_VERDICT: { status: 400, message: 'Неизвестный результат проверки ответа.' },
    NO_PENDING_ANSWER: { status: 409, message: 'Нет вопроса, ожидающего проверки.' },
    ATTEMPT_ALREADY_RESOLVED: { status: 409, message: 'Эта попытка уже проверена.' },
    GAME_NOT_PAUSABLE: { status: 409, message: 'Сейчас нельзя изменить состояние паузы.' },
    UNDO_NOT_ALLOWED: { status: 409, message: 'Последнее решение уже нельзя безопасно отменить.' },
    FINISH_REASON_REQUIRED: { status: 400, message: 'Укажите причину завершения партии.' },
    GAME_ALREADY_FINISHED: { status: 409, message: 'Партия уже завершена.' },
    QUESTION_BANK_EMPTY: { status: 500, message: 'Банк вопросов не загружен.' },
    IDEMPOTENCY_KEY_REUSED: { status: 409, message: 'Ключ запроса уже использован для другого действия.' },
    REQUEST_IN_PROGRESS: { status: 409, message: 'Предыдущий запрос ещё обрабатывается.' },
    ROOM_CODE_TAKEN: { status: 409, message: 'Код комнаты занят. Повторите создание.' },
    FORBIDDEN: { status: 403, message: 'У вашей роли нет разрешения на это действие.' },
  }
  const item = map[code]
  return new ApiError(item ? code : 'INTERNAL_ERROR', item?.message ?? 'Не удалось обработать запрос.', item?.status ?? 500)
}

function createClients(authorization: string): { userClient: SupabaseClient; adminClient: SupabaseClient } {
  const supabaseUrl = Deno.env.get('SUPABASE_URL')
  if (!supabaseUrl) throw new ApiError('SERVER_CONFIG', 'Не задан SUPABASE_URL.', 500)
  const publishableKey = getKeyFromDefaultSecret('SUPABASE_PUBLISHABLE_KEYS')
  const secretKey = getKeyFromDefaultSecret('SUPABASE_SECRET_KEYS')

  const userClient = createClient(supabaseUrl, publishableKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: { Authorization: authorization } },
  })
  const adminClient = createClient(supabaseUrl, secretKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  })
  return { userClient, adminClient }
}

async function callRpc(admin: SupabaseClient, name: string, args: JsonObject): Promise<any> {
  const { data, error } = await admin.rpc(name, args as never)
  if (error) throw mapDatabaseError(error.message)
  return data
}

async function broadcast(
  supabaseUrl: string,
  secretKey: string,
  topic: string,
  event: string,
  payload: JsonObject,
): Promise<void> {
  const endpoint = `${supabaseUrl}/realtime/v1/api/broadcast/${encodeURIComponent(topic)}/events/${encodeURIComponent(event)}?private=true`
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { apikey: secretKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new Error(`Realtime broadcast failed (${response.status}): ${text.slice(0, 180)}`)
  }
}

async function emitGameEvent(
  supabaseUrl: string,
  secretKey: string,
  gameId: string,
  event: string,
  publicPayload: JsonObject,
  teamEvents: Array<{ teamId: string; event: string; payload: JsonObject }> = [],
  teacherPayload?: JsonObject,
): Promise<boolean> {
  const jobs: Promise<void>[] = [broadcast(supabaseUrl, secretKey, `game:${gameId}`, event, publicPayload)]
  for (const item of teamEvents) {
    jobs.push(broadcast(supabaseUrl, secretKey, `game:${gameId}:team:${item.teamId}`, item.event, item.payload))
  }
  if (teacherPayload) {
    jobs.push(broadcast(supabaseUrl, secretKey, `game:${gameId}:teacher`, event, teacherPayload))
  }
  const results = await Promise.allSettled(jobs)
  return results.every((result) => result.status === 'fulfilled')
}

function requireObject(value: unknown, field: string): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ApiError('INVALID_INPUT', `Поле ${field} должно быть объектом.`, 400)
  }
  return value as JsonObject
}

function requireIdempotencyKey(payload: JsonObject): string {
  return requireUuid(payload.idempotencyKey, 'idempotencyKey')
}

function getAppBaseUrl(): string | null {
  const value = Deno.env.get('APP_BASE_URL')
  if (!value) return null
  try {
    const parsed = new URL(value)
    if (!['https:', 'http:'].includes(parsed.protocol)) return null
    return parsed.toString().replace(/\/$/, '')
  } catch {
    return null
  }
}

function makeInviteUrl(role: string, token: string): string | null {
  const base = getAppBaseUrl()
  if (!base) return null
  return `${base}/?role=${encodeURIComponent(role)}#invite=${encodeURIComponent(token)}`
}

async function handleAction(
  admin: SupabaseClient,
  actorId: string,
  action: Action,
  payload: JsonObject,
): Promise<{ response: JsonObject; gameId?: string; broadcastOk?: boolean }> {
  const supabaseUrl = Deno.env.get('SUPABASE_URL')!
  const secretKey = getKeyFromDefaultSecret('SUPABASE_SECRET_KEYS')

  if (action === 'create-game') {
    const teamNames = requireObject(payload.teamNames, 'teamNames')
    const team1Name = requireString(teamNames.team1, 'teamNames.team1', 40)
    const team2Name = requireString(teamNames.team2, 'teamNames.team2', 40)
    const idempotencyKey = requireIdempotencyKey(payload)
    const inviteSecret = Deno.env.get('GAME_INVITE_HMAC_SECRET')
    if (!inviteSecret || new TextEncoder().encode(inviteSecret).length < 32) {
      throw new ApiError('SERVER_CONFIG', 'GAME_INVITE_HMAC_SECRET должен содержать не менее 32 байт.', 500)
    }

    const [teacherToken, team1Token, team2Token] = await Promise.all([
      deterministicInviteToken(inviteSecret, actorId, idempotencyKey, 'teacher'),
      deterministicInviteToken(inviteSecret, actorId, idempotencyKey, 'team1'),
      deterministicInviteToken(inviteSecret, actorId, idempotencyKey, 'team2'),
    ])
    const [teacherHash, team1Hash, team2Hash] = await Promise.all([
      sha256Hex(teacherToken), sha256Hex(team1Token), sha256Hex(team2Token),
    ])

    let data: any = null
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        data = await callRpc(admin, 'rpc_create_game', {
          p_actor_id: actorId,
          p_team1_name: team1Name,
          p_team2_name: team2Name,
          p_room_code: generateRoomCode(),
          p_teacher_token_hash: teacherHash,
          p_team1_token_hash: team1Hash,
          p_team2_token_hash: team2Hash,
          p_idempotency_key: idempotencyKey,
        })
        break
      } catch (error) {
        if (!(error instanceof ApiError) || error.code !== 'ROOM_CODE_TAKEN' || attempt === 4) throw error
      }
    }

    // Создатель комнаты сразу подключается как ведущий через свой токен.
    await callRpc(admin, 'rpc_join_game', {
      p_actor_id: actorId,
      p_invite_hash: teacherHash,
      p_idempotency_key: crypto.randomUUID(),
    })

    const invites = {
      team1: { token: team1Token, url: makeInviteUrl('team1', team1Token) },
      team2: { token: team2Token, url: makeInviteUrl('team2', team2Token) },
    }
    const teacherInvite = { token: teacherToken, url: makeInviteUrl('teacher', teacherToken) }
    const ok = await emitGameEvent(supabaseUrl, secretKey, data.gameId, 'game_created', {
      gameId: data.gameId, roomCode: data.roomCode, phase: data.phase,
    })
    return {
      response: { game: data, invites, teacherInvite, syncWarning: !ok },
      gameId: data.gameId,
      broadcastOk: ok,
    }
  }

  if (action === 'join-game') {
    const inviteToken = requireString(payload.inviteToken, 'inviteToken', 300)
    const idempotencyKey = requireIdempotencyKey(payload)
    const inviteHash = await sha256Hex(inviteToken)
    const data = await callRpc(admin, 'rpc_join_game', {
      p_actor_id: actorId, p_invite_hash: inviteHash, p_idempotency_key: idempotencyKey,
    })
    const ok = await emitGameEvent(supabaseUrl, secretKey, data.gameId, 'member_joined', {
      role: data.role, teamId: data.teamId ?? null, phase: data.phase,
    })
    return { response: { membership: data, syncWarning: !ok }, gameId: data.gameId, broadcastOk: ok }
  }

  if (action === 'touch-session') {
    const gameId = requireUuid(payload.gameId, 'gameId')
    const data = await callRpc(admin, 'rpc_touch_session', { p_actor_id: actorId, p_game_id: gameId })
    return { response: data as JsonObject, gameId }
  }

  if (action === 'get-game-state') {
    const gameId = requireUuid(payload.gameId, 'gameId')
    const data = await callRpc(admin, 'rpc_get_game_state', { p_actor_id: actorId, p_game_id: gameId })
    return { response: data as JsonObject, gameId }
  }

  if (action === 'place-fleet') {
    const gameId = requireUuid(payload.gameId, 'gameId')
    const ships = payload.ships
    if (!Array.isArray(ships)) throw new ApiError('INVALID_INPUT', 'Поле ships должно быть массивом.', 400)
    const data = await callRpc(admin, 'rpc_place_fleet', {
      p_actor_id: actorId, p_game_id: gameId, p_ships: ships, p_idempotency_key: requireIdempotencyKey(payload),
    })
    const snapshot = await callRpc(admin, 'rpc_get_game_state', { p_actor_id: actorId, p_game_id: gameId })
    const ok = await emitGameEvent(supabaseUrl, secretKey, gameId, 'fleet_updated', {
      teamId: snapshot.teamId, shipsPlaced: data.shipsPlaced, cellsPlaced: data.cellsPlaced,
    }, [{ teamId: snapshot.teamId, event: 'own_fleet_updated', payload: { shipsPlaced: data.shipsPlaced, cellsPlaced: data.cellsPlaced } }])
    return { response: { ...data, syncWarning: !ok }, gameId, broadcastOk: ok }
  }

  if (action === 'confirm-fleet') {
    const gameId = requireUuid(payload.gameId, 'gameId')
    const data = await callRpc(admin, 'rpc_confirm_fleet', {
      p_actor_id: actorId, p_game_id: gameId, p_idempotency_key: requireIdempotencyKey(payload),
    })
    const snapshot = await callRpc(admin, 'rpc_get_game_state', { p_actor_id: actorId, p_game_id: gameId })
    const ok = await emitGameEvent(supabaseUrl, secretKey, gameId, 'fleet_confirmed', {
      teamId: snapshot.teamId, fleetReady: data.fleetReady, phase: data.gamePhase, bothTeamsReady: data.bothTeamsReady,
    })
    return { response: { ...data, syncWarning: !ok }, gameId, broadcastOk: ok }
  }

  if (action === 'start-game') {
    const gameId = requireUuid(payload.gameId, 'gameId')
    const data = await callRpc(admin, 'rpc_start_game', {
      p_actor_id: actorId, p_game_id: gameId, p_idempotency_key: requireIdempotencyKey(payload),
    })
    const ok = await emitGameEvent(supabaseUrl, secretKey, gameId, 'game_started', data)
    return { response: { ...data, syncWarning: !ok }, gameId, broadcastOk: ok }
  }

  if (action === 'fire-shot') {
    const gameId = requireUuid(payload.gameId, 'gameId')
    const rowNo = requireInt(payload.rowNo, 'rowNo', 1, 10)
    const colNo = requireInt(payload.colNo, 'colNo', 1, 10)
    const data = await callRpc(admin, 'rpc_fire_shot', {
      p_actor_id: actorId, p_game_id: gameId, p_row_no: rowNo, p_col_no: colNo,
      p_idempotency_key: requireIdempotencyKey(payload),
    })

    if (data.outcome === 'miss') {
      const ok = await emitGameEvent(supabaseUrl, secretKey, gameId, 'shot_missed', {
        outcome: 'miss', rowNo, colNo, coordinate: formatCoordinate(rowNo, colNo),
        attackingTeamId: data.attackingTeamId ?? null,
        defendingTeamId: data.defendingTeamId ?? null,
        nextActiveTeamId: data.nextActiveTeamId,
        phase: data.phase,
      })
      return { response: { ...data, syncWarning: !ok }, gameId, broadcastOk: ok }
    }

    const teamId = data.attackingTeamId
    const question = data.question
    const coordinate = formatCoordinate(data.rowNo, data.colNo)
    const ok = await emitGameEvent(
      supabaseUrl,
      secretKey,
      gameId,
      'answer_pending',
      { phase: 'pending_answer', attackingTeamId: teamId, message: 'Команда отвечает на вопрос.' },
      [{ teamId, event: 'question_required', payload: { attemptId: data.attemptId, coordinate, question } }],
      { attemptId: data.attemptId, attackingTeamId: teamId, coordinate, question, answerKey: data.answerKey, explanation: data.explanation },
    )
    return {
      response: {
        outcome: data.outcome,
        attemptId: data.attemptId,
        coordinate,
        question,
        phase: data.phase,
        syncWarning: !ok,
      },
      gameId,
      broadcastOk: ok,
    }
  }

  if (action === 'judge-answer') {
    const gameId = requireUuid(payload.gameId, 'gameId')
    const attemptId = requireUuid(payload.attemptId, 'attemptId')
    const verdict = requireString(payload.verdict, 'verdict', 20)
    if (!['correct', 'incorrect', 'no_answer'].includes(verdict)) {
      throw new ApiError('INVALID_INPUT', 'Допустимые решения: correct, incorrect или no_answer.', 400)
    }
    const data = await callRpc(admin, 'rpc_judge_answer', {
      p_actor_id: actorId, p_game_id: gameId, p_attempt_id: attemptId,
      p_verdict: verdict, p_idempotency_key: requireIdempotencyKey(payload),
    })

    let publicPayload: JsonObject
    if (data.attemptResult === 'confirmed_hit') {
      publicPayload = {
        attemptResult: data.attemptResult,
        coordinate: formatCoordinate(data.rowNo, data.colNo),
        attackingTeamId: data.attackingTeamId,
        defendingTeamId: data.defendingTeamId,
        score: data.score,
        shipDestroyed: data.shipDestroyed,
        destroyedShips: data.destroyedShips,
        fleetDestroyed: data.fleetDestroyed,
        activeTeamId: data.activeTeamId,
        winnerTeamId: data.winnerTeamId,
        phase: data.phase,
      }
    } else {
      // Координату неудачной попытки не раскрываем сопернику.
      publicPayload = {
        attemptResult: data.attemptResult,
        activeTeamId: data.activeTeamId,
        phase: data.phase,
      }
    }

    const teamEvents = [
      {
        teamId: data.attackingTeamId,
        event: 'answer_result',
        payload: {
          attemptId, attemptResult: data.attemptResult,
          coordinate: formatCoordinate(data.rowNo, data.colNo),
          scoreDelta: data.scoreDelta, score: data.score,
          shipDestroyed: data.shipDestroyed, fleetDestroyed: data.fleetDestroyed,
        },
      },
    ]
    const ok = await emitGameEvent(supabaseUrl, secretKey, gameId, 'answer_resolved', publicPayload, teamEvents, data)
    return { response: { ...data, coordinate: formatCoordinate(data.rowNo, data.colNo), syncWarning: !ok }, gameId, broadcastOk: ok }
  }

  if (action === 'pause-game' || action === 'resume-game') {
    const gameId = requireUuid(payload.gameId, 'gameId')
    const paused = action === 'pause-game'
    const data = await callRpc(admin, 'rpc_set_game_paused', {
      p_actor_id: actorId, p_game_id: gameId, p_paused: paused,
      p_idempotency_key: requireIdempotencyKey(payload),
    })
    const ok = await emitGameEvent(supabaseUrl, secretKey, gameId, paused ? 'game_paused' : 'game_resumed', data)
    return { response: { ...data, syncWarning: !ok }, gameId, broadcastOk: ok }
  }

  if (action === 'undo-last-judgment') {
    const gameId = requireUuid(payload.gameId, 'gameId')
    const attemptId = requireUuid(payload.attemptId, 'attemptId')
    const data = await callRpc(admin, 'rpc_undo_last_judgment', {
      p_actor_id: actorId, p_game_id: gameId, p_attempt_id: attemptId,
      p_idempotency_key: requireIdempotencyKey(payload),
    })
    const teacherSnapshot = await callRpc(admin, 'rpc_get_game_state', { p_actor_id: actorId, p_game_id: gameId })
    const pending = teacherSnapshot.pendingAttempt
    if (!pending) throw new ApiError('INTERNAL_ERROR', 'После отмены не удалось восстановить вопрос.', 500)
    const teamPayload = {
      attemptId: pending.attemptId,
      coordinate: formatCoordinate(pending.rowNo, pending.colNo),
      question: { id: pending.questionId, number: pending.questionNumber, prompt: pending.prompt },
    }
    const teamEvents = [{ teamId: pending.attackingTeamId, event: 'question_reopened', payload: teamPayload }]
    const ok = await emitGameEvent(supabaseUrl, secretKey, gameId, 'judgment_undone', {
      phase: data.phase, activeTeamId: data.activeTeamId,
      message: 'Ведущий отменил последнее решение и повторно открыл проверку.',
    }, teamEvents, pending)
    return { response: { ...data, syncWarning: !ok }, gameId, broadcastOk: ok }
  }

  if (action === 'finish-game') {
    const gameId = requireUuid(payload.gameId, 'gameId')
    const reason = requireString(payload.reason, 'reason', 300)
    const data = await callRpc(admin, 'rpc_finish_game', {
      p_actor_id: actorId, p_game_id: gameId, p_reason: reason,
      p_idempotency_key: requireIdempotencyKey(payload),
    })
    const ok = await emitGameEvent(supabaseUrl, secretKey, gameId, 'game_cancelled', data)
    return { response: { ...data, syncWarning: !ok }, gameId, broadcastOk: ok }
  }

  throw new ApiError('ACTION_NOT_SUPPORTED', 'Неизвестное действие.', 404)
}

Deno.serve(async (request: Request): Promise<Response> => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  if (request.method !== 'POST') return jsonResponse({ error: { code: 'METHOD_NOT_ALLOWED', message: 'Используйте POST.' } }, 405)

  try {
    const authorization = request.headers.get('Authorization')
    if (!authorization || !authorization.startsWith('Bearer ')) {
      throw new ApiError('AUTH_REQUIRED', 'Требуется активная игровая сессия.', 401)
    }

    const { userClient, adminClient } = createClients(authorization)
    const token = authorization.slice('Bearer '.length).trim()
    const { data: userData, error: userError } = await userClient.auth.getUser(token)
    if (userError || !userData.user) {
      throw new ApiError('AUTH_REQUIRED', 'Игровая сессия недействительна. Подключитесь снова.', 401)
    }

    let body: unknown
    try {
      body = await request.json()
    } catch {
      throw new ApiError('INVALID_INPUT', 'Тело запроса должно быть корректным JSON.', 400)
    }
    const input = requireObject(body, 'body')
    const action = requireString(input.action, 'action', 50) as Action
    const payload = requireObject(input.payload ?? {}, 'payload')

    const result = await handleAction(adminClient, userData.user.id, action, payload)
    return jsonResponse({ data: result.response })
  } catch (error) {
    if (error instanceof ApiError) {
      return jsonResponse({ error: { code: error.code, message: error.message, details: error.details } }, error.status)
    }
    console.error('game-api unhandled error:', error)
    return jsonResponse({ error: { code: 'INTERNAL_ERROR', message: 'Внутренняя ошибка сервера.' } }, 500)
  }
})
