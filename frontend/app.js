import { COLUMN_LABELS, formatCoordinate, validateFleetPlacement } from './game-engine.mjs';

const APP_KEY = 'morskoy_boy_session_v1';
const BRANDING_KEY = 'sea_pirates_branding_draft_v2';
const CREW_COLORS = { tide: '#55A9B2', coral: '#D98262', gold: '#D2A85F', violet: '#9B8AC7', pine: '#77A68C' };
const CREW_EMBLEMS = { compass: 'compass.svg', kraken: 'kraken.svg', anchor: 'anchor-crest.svg', wheel: 'ship-wheel.svg', shark: 'shark.svg' };
const CREW_EMBLEM_LABELS = { compass: 'Компас', kraken: 'Кракен', anchor: 'Якорь', wheel: 'Штурвал', shark: 'Акула' };
function loadBrandingDraft() {
  const defaults = { team1: { color: 'tide', emblem: 'compass' }, team2: { color: 'coral', emblem: 'kraken' } };
  try {
    const saved = JSON.parse(localStorage.getItem(BRANDING_KEY) || 'null') || {};
    for (const slot of [1, 2]) {
      const key = `team${slot}`;
      if (saved[key]) {
        if (CREW_COLORS[saved[key].color]) defaults[key].color = saved[key].color;
        if (CREW_EMBLEMS[saved[key].emblem]) defaults[key].emblem = saved[key].emblem;
      }
    }
  } catch { /* use fresh defaults */ }
  return defaults;
}
let teamBrandingDraft = loadBrandingDraft();
const FLEET_LENGTHS = [4, 3, 3, 2, 2, 2, 1, 1, 1, 1];
const EXPECTED_COUNTS = { 4: 1, 3: 2, 2: 3, 1: 4 };
const root = document.querySelector('#app');
const toastRegion = document.querySelector('#toastRegion');
const connectionStatus = document.querySelector('#connectionStatus');
const exitButton = document.querySelector('#exitButton');
const demoButton = document.querySelector('#demoButton');

let supabase = null;
let supabaseInitPromise = null;
let sessionData = readSavedSession();
let snapshot = null;
let channels = [];
let heartbeatTimer = null;
let refreshTimer = null;
let refreshInFlight = false;
let actionInFlight = false;
let placementShips = [];
let selectedShipLength = 4;
let selectedOrientation = 'horizontal';
let selectedShot = null;
let activeAttempt = null;
let eventBuffer = [];
let demoMode = false;
let demoStage = 0;
let demoSelectedCell = { rowNo: 4, colNo: 3 };
let demoVerdict = 'correct';
let demoPaused = false;
let aiMode = false;
let aiGame = null;

// A compact multiple-choice deck for the offline presentation duel.
// Correct answers are aligned with the project's teacher answer bank.
const AI_QUIZ_DECK = [
  { id: 'q-001', number: 1, prompt: 'Какой четырёхугольник называется параллелограммом?', options: ['У которого противоположные стороны попарно параллельны', 'У которого хотя бы одна пара сторон параллельна', 'У которого все углы прямые', 'У которого все стороны равны'], correctIndex: 0, answer: 'Противоположные стороны попарно параллельны.', explanation: 'Это определяющее свойство параллелограмма.' },
  { id: 'q-002', number: 2, prompt: 'Сколько пар параллельных сторон имеет трапеция?', options: ['Ни одной', 'Одну', 'Две', 'Три'], correctIndex: 1, answer: 'Одну пару — основания трапеции.', explanation: 'Две другие стороны трапеции не параллельны.' },
  { id: 'q-004', number: 4, prompt: 'Верно ли, что квадрат является ромбом?', options: ['Нет, это разные фигуры', 'Да, квадрат — частный случай ромба', 'Только если диагонали не равны', 'Только если стороны разной длины'], correctIndex: 1, answer: 'Да. Квадрат — ромб, у которого все углы прямые.', explanation: 'У квадрата все стороны равны, значит он удовлетворяет определению ромба.' },
  { id: 'q-005', number: 5, prompt: 'Является ли прямоугольник параллелограммом?', options: ['Нет, у него нет параллельных сторон', 'Только если он является квадратом', 'Да, у него противоположные стороны попарно параллельны', 'Только если его диагонали перпендикулярны'], correctIndex: 2, answer: 'Да, прямоугольник является параллелограммом.', explanation: 'Прямоугольник имеет две пары параллельных противоположных сторон.' },
  { id: 'q-007', number: 7, prompt: 'Что такое средняя линия трапеции?', options: ['Диагональ трапеции', 'Отрезок между вершинами оснований', 'Отрезок, соединяющий середины боковых сторон', 'Перпендикуляр между основаниями'], correctIndex: 2, answer: 'Отрезок, соединяющий середины боковых сторон.', explanation: 'Средняя линия параллельна основаниям и равна их полусумме.' },
  { id: 'q-011', number: 11, prompt: 'Какое свойство имеют диагонали прямоугольника?', options: ['Перпендикулярны и не делятся пополам', 'Равны и точкой пересечения делятся пополам', 'Всегда являются биссектрисами углов', 'Всегда равны сторонам'], correctIndex: 1, answer: 'Диагонали прямоугольника равны и точкой пересечения делятся пополам.', explanation: 'Это сочетание свойств диагоналей параллелограмма и прямоугольника.' },
  { id: 'q-013', number: 13, prompt: 'Чему равна сумма внутренних углов выпуклого четырёхугольника?', options: ['180°', '270°', '360°', '540°'], correctIndex: 2, answer: '360°.', explanation: 'Диагональ делит выпуклый четырёхугольник на два треугольника: 180° + 180°.' },
  { id: 'q-014', number: 14, prompt: 'Один угол параллелограмма равен 55°. Каковы остальные углы?', options: ['55°, 55°, 125°', '125°, 55°, 125°', '90°, 90°, 125°', '55°, 125°, 55°'], correctIndex: 1, answer: '55°, 125°, 55°, 125° по кругу.', explanation: 'Противоположные углы равны, а соседние в сумме дают 180°.' },
  { id: 'q-016', number: 16, prompt: 'Диагонали ромба равны 6 см и 8 см. Чему равна его сторона?', options: ['4 см', '5 см', '7 см', '10 см'], correctIndex: 1, answer: '5 см.', explanation: 'Половины диагоналей равны 3 см и 4 см. По теореме Пифагора сторона равна √(3² + 4²) = 5 см.' },
  { id: 'q-018', number: 18, prompt: 'Как связана диагональ квадрата со стороной?', options: ['d = 2a', 'd = a√2', 'd = a/2', 'd = a²'], correctIndex: 1, answer: 'd = a√2.', explanation: 'Диагональ — гипотенуза прямоугольного треугольника с катетами a и a.' },
  { id: 'q-020', number: 20, prompt: 'Какое условие достаточно, чтобы доказать, что четырёхугольник — параллелограмм?', options: ['Одна пара противоположных сторон равна и параллельна', 'Две соседние стороны равны', 'Один угол прямой', 'Диагонали имеют разную длину'], correctIndex: 0, answer: 'Одна пара противоположных сторон равна и параллельна.', explanation: 'Это один из признаков параллелограмма.' },
  { id: 'q-024', number: 24, prompt: 'Основания трапеции равны 5 см и 11 см. Чему равна средняя линия?', options: ['6 см', '7 см', '8 см', '16 см'], correctIndex: 2, answer: '8 см.', explanation: 'Средняя линия равна полусумме оснований: (5 + 11) / 2 = 8 см.' },
  { id: 'q-027', number: 27, prompt: 'Если диагонали трапеции равны, какой является трапеция?', options: ['Прямоугольной', 'Равнобедренной', 'Произвольной', 'Обязательно прямоугольником'], correctIndex: 1, answer: 'Равнобедренной.', explanation: 'Равенство диагоналей трапеции является признаком равнобедренной трапеции.' },
  { id: 'q-030', number: 30, prompt: 'У какого изучаемого четырёхугольника диагонали перпендикулярны, но не обязательно равны?', options: ['У прямоугольника общего вида', 'У ромба', 'У любой трапеции', 'У любого параллелограмма'], correctIndex: 1, answer: 'У ромба (в том числе квадрата).', explanation: 'Диагонали ромба взаимно перпендикулярны и делятся точкой пересечения пополам.' },
  { id: 'q-031', number: 31, prompt: 'Сколько осей симметрии имеет прямоугольник, который не является квадратом?', options: ['Ни одной', 'Одну', 'Две', 'Четыре'], correctIndex: 2, answer: 'Две оси симметрии.', explanation: 'Оси проходят через середины противоположных сторон и параллельны сторонам прямоугольника.' },
  { id: 'q-035', number: 35, prompt: 'Если в четырёхугольнике три угла прямые, каким будет четвёртый?', options: ['Острым', 'Тупым', 'Развёрнутым', 'Тоже прямым'], correctIndex: 3, answer: 'Тоже прямым.', explanation: 'Сумма углов четырёхугольника равна 360°, поэтому четвёртый угол равен 90°.' },
  { id: 'q-037', number: 37, prompt: 'Если в параллелограмме один угол прямой, что это за фигура?', options: ['Ромб', 'Трапеция', 'Прямоугольник', 'Дельтоид'], correctIndex: 2, answer: 'Прямоугольник.', explanation: 'Соседние углы параллелограмма дополнительные, а противоположные равны. Все четыре угла будут прямыми.' },
  { id: 'q-040', number: 40, prompt: 'Является ли квадрат частным случаем ромба?', options: ['Да', 'Нет', 'Только при равных диагоналях', 'Только если он вписан в окружность'], correctIndex: 0, answer: 'Да. Квадрат — ромб с прямыми углами.', explanation: 'Все стороны квадрата равны, поэтому он является ромбом.' },
  { id: 'q-048', number: 48, prompt: 'На какие фигуры диагональ делит параллелограмм?', options: ['На два равных треугольника', 'На два прямоугольника', 'На четыре равных квадрата', 'На два разных треугольника'], correctIndex: 0, answer: 'На два равных треугольника.', explanation: 'У треугольников общая диагональ, а противоположные стороны параллелограмма равны.' },
  { id: 'q-060', number: 60, prompt: 'Один угол параллелограмма равен 73°. Чему равен противоположный угол?', options: ['17°', '73°', '107°', '147°'], correctIndex: 1, answer: '73°.', explanation: 'Противоположные углы параллелограмма равны.' }
];

function readSavedSession() {
  try { return JSON.parse(localStorage.getItem(APP_KEY) || 'null'); }
  catch { return null; }
}
function saveSession(next) {
  sessionData = next;
  if (next) localStorage.setItem(APP_KEY, JSON.stringify(next));
  else localStorage.removeItem(APP_KEY);
}
function uuid() { return crypto.randomUUID(); }
function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}
function toast(message, type = '') {
  const item = document.createElement('div');
  item.className = `toast ${type}`;
  item.textContent = message;
  toastRegion.append(item);
  window.setTimeout(() => item.remove(), 4200);
}
function setConnection(online, label = '') {
  connectionStatus.className = `connection-pill ${online ? 'online' : 'offline'}`;
  connectionStatus.innerHTML = `<i></i>${esc(label || (online ? 'На связи' : 'Нет соединения'))}`;
}
function setBusy(isBusy) {
  // Event handlers ignore further actions while a request is in flight.
  // Do not mass-toggle `disabled`: doing so could unlock controls that the
  // current game state intentionally keeps unavailable (for example during pause).
  actionInFlight = isBusy;
  root?.toggleAttribute('aria-busy', isBusy);
}
function hasConfig() {
  const cfg = window.APP_CONFIG || {};
  return typeof cfg.SUPABASE_URL === 'string'
    && cfg.SUPABASE_URL.startsWith('https://')
    && typeof cfg.SUPABASE_PUBLISHABLE_KEY === 'string'
    && cfg.SUPABASE_PUBLISHABLE_KEY.startsWith('sb_publishable_');
}

async function initSupabase() {
  if (!hasConfig()) return false;
  const { createClient } = await import('https://esm.sh/@supabase/supabase-js@2.91.0');
  const cfg = window.APP_CONFIG;
  supabase = createClient(cfg.SUPABASE_URL, cfg.SUPABASE_PUBLISHABLE_KEY, {
    auth: { autoRefreshToken: true, persistSession: true, detectSessionInUrl: false },
    realtime: { params: { eventsPerSecond: 10 } }
  });
  return true;
}

async function ensureSupabaseReady() {
  if (supabase) return true;
  if (!hasConfig()) throw new Error('Сначала настройте подключение к Supabase.');
  if (!supabaseInitPromise) {
    supabaseInitPromise = initSupabase().finally(() => { supabaseInitPromise = null; });
  }
  const ready = await supabaseInitPromise;
  if (!ready || !supabase) throw new Error('Не удалось инициализировать подключение к Supabase.');
  return true;
}

async function ensureAuth() {
  await ensureSupabaseReady();
  const current = await supabase.auth.getSession();
  if (current.data?.session) return current.data.session;
  const created = await supabase.auth.signInAnonymously();
  if (created.error) throw created.error;
  if (!created.data?.session) throw new Error('Не удалось создать игровую сессию.');
  return created.data.session;
}

async function callApi(action, payload = {}) {
  await ensureAuth();
  const { data, error } = await supabase.functions.invoke('game-api', {
    body: { action, payload }
  });
  if (error) {
    let message = error.message || 'Ошибка обращения к серверу.';
    try {
      const body = await error.context?.json?.();
      if (body?.error?.message) message = body.error.message;
    } catch { /* response may already be consumed */ }
    throw new Error(message);
  }
  if (data?.error) throw new Error(data.error.message || 'Сервер отклонил действие.');
  if (!data || !('data' in data)) throw new Error('Сервер вернул ответ неожиданного формата.');
  return data.data;
}

function inviteFromUrl() {
  const hash = new URLSearchParams(location.hash.slice(1));
  return hash.get('invite') || '';
}

async function createGame(form) {
  const team1 = form.elements.team1.value.trim();
  const team2 = form.elements.team2.value.trim();
  if (!team1 || !team2) throw new Error('Укажите названия обеих команд.');
  if (team1.length > 40 || team2.length > 40) throw new Error('Название команды должно быть не длиннее 40 символов.');
  const selectedBranding = { 1: cleanBranding(teamBrandingDraft.team1, 1), 2: cleanBranding(teamBrandingDraft.team2, 2) };
  const result = await callApi('create-game', { teamNames: { team1, team2 }, idempotencyKey: uuid() });
  const game = result.game;
  saveSession({
    gameId: game.gameId,
    roomCode: game.roomCode,
    role: 'teacher',
    teamId: null,
    teamNames: game.teams?.map((t) => t.name) || [team1, team2],
    teamBrandingBySlot: selectedBranding,
    invites: result.invites,
    teacherInvite: result.teacherInvite,
    createdAt: new Date().toISOString()
  });
  history.replaceState(null, '', location.pathname);
  await enterRoom();
  toast('Игровая комната создана.', 'success');
}

function extractInviteToken(rawValue) {
  const raw = String(rawValue || '').trim();
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) {
    try {
      const url = new URL(raw);
      const value = new URLSearchParams(url.hash.replace(/^#/, '')).get('invite');
      if (value) return value;
    } catch { /* fall through and treat as token */ }
  }
  return raw;
}

async function joinGame(inviteToken) {
  const inviteBrand = brandingFromInvite(inviteToken);
  const token = extractInviteToken(inviteToken);
  if (!token) throw new Error('Вставьте персональную ссылку или токен приглашения.');
  const result = await callApi('join-game', { inviteToken: token, idempotencyKey: uuid() });
  const membership = result.membership;
  saveSession({
    gameId: membership.gameId,
    roomCode: membership.roomCode,
    role: membership.role,
    teamId: membership.teamId || null,
    teamBrandingBySlot: inviteBrand,
    teamBranding: inviteBrand?.[1] || null,
    joinedAt: new Date().toISOString()
  });
  history.replaceState(null, '', location.pathname);
  await enterRoom();
  toast('Вы подключились к игровой комнате.', 'success');
}

async function refreshState(showError = false) {
  if (!sessionData?.gameId || !supabase || refreshInFlight) return;
  refreshInFlight = true;
  try {
    const next = await callApi('get-game-state', { gameId: sessionData.gameId });
    snapshot = next;
    if (sessionData.role === 'team' && Array.isArray(next.ownFleet) && next.ownFleet.length) {
      if (!placementShips.length && next.ownFleet.length) {
        placementShips = next.ownFleet.map((s) => ({
          length: Number(s.length), orientation: s.orientation,
          startRow: Number(s.startRow), startCol: Number(s.startCol)
        }));
      }
    }
    render();
    setConnection(true, 'Синхронизировано');
  } catch (error) {
    setConnection(false, 'Переподключение');
    if (showError) toast(error.message, 'error');
  } finally {
    refreshInFlight = false;
  }
}

function stopRealtime() {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  if (refreshTimer) clearInterval(refreshTimer);
  heartbeatTimer = null;
  refreshTimer = null;
  channels.forEach((channel) => supabase?.removeChannel(channel));
  channels = [];
}

async function startRealtime() {
  stopRealtime();
  if (!sessionData?.gameId || !supabase) return;
  const auth = await ensureAuth();
  await supabase.realtime.setAuth(auth.access_token);
  const topics = [`game:${sessionData.gameId}`];
  if (sessionData.role === 'teacher') topics.push(`game:${sessionData.gameId}:teacher`);
  if (sessionData.role === 'team' && sessionData.teamId) topics.push(`game:${sessionData.gameId}:team:${sessionData.teamId}`);
  const events = [
    'game_created', 'member_joined', 'fleet_updated', 'own_fleet_updated', 'fleet_confirmed',
    'game_started', 'shot_missed', 'answer_pending', 'question_required', 'answer_resolved',
    'answer_result', 'game_paused', 'game_resumed', 'judgment_undone', 'question_reopened', 'game_cancelled'
  ];
  for (const topic of topics) {
    const channel = supabase.channel(topic, { config: { private: true } });
    for (const event of events) {
      channel.on('broadcast', { event }, ({ payload }) => {
        eventBuffer.unshift({ event, payload, time: new Date().toISOString() });
        eventBuffer = eventBuffer.slice(0, 20);
        refreshState(false);
      });
    }
    channel.subscribe((status) => {
      if (status === 'SUBSCRIBED') setConnection(true, 'На связи');
      else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') setConnection(false, 'Нет соединения');
    });
    channels.push(channel);
  }
  heartbeatTimer = setInterval(async () => {
    try { await callApi('touch-session', { gameId: sessionData.gameId }); }
    catch { setConnection(false, 'Переподключение'); }
  }, 20000);
  refreshTimer = setInterval(() => refreshState(false), 30000);
}

async function enterRoom() {
  eventBuffer = [];
  placementShips = [];
  selectedShot = null;
  await refreshState(true);
  await startRealtime();
  exitButton.classList.remove('hidden');
}

function leaveRoom() {
  stopRealtime();
  snapshot = null;
  placementShips = [];
  selectedShot = null;
  activeAttempt = null;
  saveSession(null);
  exitButton.classList.add('hidden');
  setConnection(false, 'Не подключено');
  render();
}

function getOwnTeam() {
  return snapshot?.teams?.find((team) => team.id === sessionData?.teamId) || null;
}
function getOpponentTeam() {
  return snapshot?.teams?.find((team) => team.id !== sessionData?.teamId) || null;
}
function phaseLabel(phase) {
  return ({ waiting_for_teams: 'Ожидание команд', placement: 'Расстановка флота', ready_to_start: 'Готовы к старту', active: 'Игра идёт', pending_answer: 'Ожидание ответа', paused: 'Пауза', finished: 'Партия завершена', cancelled: 'Партия прекращена' })[phase] || phase || 'Неизвестно';
}
function coordinateLabel(rowNo, colNo) {
  try { return formatCoordinate(Number(rowNo), Number(colNo)); }
  catch { return '—'; }
}
function coordinateDescription(rowNo, colNo) {
  const label = coordinateLabel(rowNo, colNo);
  if (label === '—') return 'Координата не определена';
  return `Столбец ${COLUMN_LABELS[Number(colNo) - 1]} · строка ${Number(rowNo)}`;
}
function teamName(teamId) { return snapshot?.teams?.find((t) => t.id === teamId)?.name || 'Команда'; }
function canFire() {
  return sessionData?.role === 'team'
    && snapshot?.game?.phase === 'active'
    && !snapshot?.game?.isPaused
    && snapshot?.game?.activeTeamId === sessionData.teamId
    && !snapshot?.pendingQuestion;
}
function toastAndRefresh(message) { toast(message, 'success'); return refreshState(false); }

function boardHTML({ title, mode, ships = [], markers = [], disabled = true, selected = null }) {
  const shipCells = new Map();
  for (const ship of ships || []) {
    const length = Number(ship.length || ship.cells?.length || 1);
    const orientation = ship.orientation === 'vertical' ? 'vertical' : 'horizontal';
    const cells = Array.isArray(ship.cells) && ship.cells.length
      ? ship.cells.map((cell) => ({ rowNo: Number(cell.rowNo), colNo: Number(cell.colNo) }))
      : Array.from({ length }, (_, index) => ({
          rowNo: Number(ship.startRow) + (orientation === 'vertical' ? index : 0),
          colNo: Number(ship.startCol) + (orientation === 'horizontal' ? index : 0)
        }));
    cells.forEach((cell, index) => {
      const part = cells.length === 1 ? 'single' : index === 0 ? 'bow' : index === cells.length - 1 ? 'stern' : 'body';
      shipCells.set(`${cell.rowNo}:${cell.colNo}`, { orientation, part, length });
    });
  }
  const markerMap = new Map();
  for (const marker of markers || []) {
    // Wrong/no-answer attempts remain in history but do not lock the coordinate.
    if (!['miss', 'confirmed_hit', 'pending'].includes(marker.result)) continue;
    const key = `${marker.rowNo}:${marker.colNo}`;
    const prev = markerMap.get(key);
    if (!prev || marker.result === 'miss' || marker.result === 'confirmed_hit') markerMap.set(key, marker.result);
  }
  const modeLabel = mode === 'target' ? 'СЕКТОР ЦЕЛИ' : mode === 'placement' ? 'ВЕРФЬ · РАССТАНОВКА' : 'ВАШ ФЛОТ';
  const boardId = mode === 'target' ? '02' : mode === 'placement' ? '01' : '01';
  let html = `<section class="board-card board-card--${mode}"><div class="board-header"><div class="board-title-wrap"><span class="board-index">${boardId}</span><div><span class="board-overline">${modeLabel}</span><h3>${esc(title)}</h3></div></div><span class="board-coordinate-stamp">10 × 10</span></div><div class="board-wrap"><div class="board"><span class="board-label board-corner">N</span>`;
  for (const label of COLUMN_LABELS) html += `<span class="board-label board-col-label">${label}</span>`;
  for (let rowNo = 1; rowNo <= 10; rowNo += 1) {
    html += `<span class="board-label board-row-label">${rowNo}</span>`;
    for (let colNo = 1; colNo <= 10; colNo += 1) {
      const key = `${rowNo}:${colNo}`;
      const marker = markerMap.get(key);
      const ship = shipCells.get(key);
      const isShip = Boolean(ship);
      const isSelected = selected?.rowNo === rowNo && selected?.colNo === colNo;
      let cls = 'cell';
      let symbol = '';
      if ((mode === 'placement' || mode === 'own') && ship) cls += ` ship ship-${ship.orientation} ship-${ship.part} ship-size-${ship.length}`;
      if (marker === 'miss') { cls += ' miss'; symbol = '·'; }
      if (marker === 'confirmed_hit') { cls += ' hit'; symbol = '×'; }
      if (marker === 'pending') { cls += ' pending'; symbol = '…'; }
      if (isSelected) cls += ' selected';
      const targetable = mode === 'target' && !marker && !disabled;
      const placeable = mode === 'placement' && !isShip && !disabled;
      if (targetable || placeable) cls += ' targetable';
      const cellCoordinate = coordinateLabel(rowNo, colNo);
      const attributes = targetable
        ? `data-action="${aiMode ? 'ai-select-shot' : 'select-shot'}" data-row="${rowNo}" data-col="${colNo}" data-coordinate="${cellCoordinate}" aria-label="Выбрать координату ${cellCoordinate}" title="${cellCoordinate}"`
        : placeable
          ? `data-action="place-cell" data-row="${rowNo}" data-col="${colNo}" data-coordinate="${cellCoordinate}" aria-label="Разместить корабль от ${cellCoordinate}" title="${cellCoordinate}"`
          : `disabled title="${cellCoordinate}"`;
      html += `<button type="button" class="${cls}" ${attributes}><span class="cell-symbol">${symbol}</span></button>`;
    }
  }
  html += '</div></div><div class="board-legend">';
  if (mode === 'placement') html += '<span class="legend-dot"><i class="legend-symbol legend-ship"></i> Ваш корабль</span><span class="legend-dot"><i class="legend-symbol legend-empty"></i> Свободный сектор</span>';
  if (mode !== 'placement') html += '<span class="legend-dot"><i class="legend-symbol hit"></i> Попадание</span><span class="legend-dot"><i class="legend-symbol miss"></i> Промах</span>';
  html += '</div></section>';
  return html;
}

function cleanBranding(value, slot = 1) {
  const fallback = slot === 2 ? { color: 'coral', emblem: 'kraken' } : { color: 'tide', emblem: 'compass' };
  return { color: CREW_COLORS[value?.color] ? value.color : fallback.color, emblem: CREW_EMBLEMS[value?.emblem] ? value.emblem : fallback.emblem };
}
function getBrandingForSlot(slot) {
  const safeSlot = Number(slot) === 2 ? 2 : 1;
  if (sessionData?.role === 'teacher' && sessionData.teamBrandingBySlot?.[safeSlot]) return cleanBranding(sessionData.teamBrandingBySlot[safeSlot], safeSlot);
  if (sessionData?.role === 'team' && sessionData.teamBrandingBySlot?.[safeSlot]) return cleanBranding(sessionData.teamBrandingBySlot[safeSlot], safeSlot);
  if (sessionData?.role === 'team' && sessionData.teamBranding) {
    const own = snapshot?.teams?.find((team) => team.id === sessionData.teamId);
    if (!own || Number(own.slot) === safeSlot) return cleanBranding(sessionData.teamBranding, safeSlot);
  }
  return cleanBranding(teamBrandingDraft[`team${safeSlot}`], safeSlot);
}
function emblemUrl(emblem) { return `./assets/sea-pirates/team/emblems/${CREW_EMBLEMS[emblem] || CREW_EMBLEMS.compass}`; }
function teamCrestMarkup(slot, size = 'medium') {
  const branding = getBrandingForSlot(slot);
  const color = CREW_COLORS[branding.color] || CREW_COLORS.tide;
  return `<span class="team-crest team-crest--${size}" style="--crew-accent:${color}"><img src="${emblemUrl(branding.emblem)}" alt="Эмблема: ${esc(CREW_EMBLEM_LABELS[branding.emblem] || 'Команда')}"></span>`;
}
function renderCrewCustomizer(slot, defaultName) {
  const key = `team${slot}`;
  const branding = cleanBranding(teamBrandingDraft[key], slot);
  const colors = [['tide','Морская волна'],['coral','Коралл'],['gold','Латунь'],['violet','Шторм'],['pine','Изумруд']];
  const emblems = Object.keys(CREW_EMBLEMS).map((emblem) => `<button type="button" class="emblem-choice ${branding.emblem === emblem ? 'is-selected' : ''}" data-action="set-crew-emblem" data-slot="${slot}" data-emblem="${emblem}" aria-label="Эмблема ${CREW_EMBLEM_LABELS[emblem]}" aria-pressed="${branding.emblem === emblem}"><img src="${emblemUrl(emblem)}" alt=""><span>${CREW_EMBLEM_LABELS[emblem]}</span></button>`).join('');
  const swatches = colors.map(([color,label]) => `<button type="button" class="color-swatch color-swatch--${color} ${branding.color === color ? 'is-selected' : ''}" data-action="set-crew-color" data-slot="${slot}" data-color="${color}" aria-label="Цвет ${label}" title="${label}" aria-pressed="${branding.color === color}"><i></i></button>`).join('');
  return `<section class="crew-builder" id="crew-builder-${slot}" data-slot="${slot}" data-color="${branding.color}" data-emblem="${branding.emblem}" style="--crew-accent:${CREW_COLORS[branding.color]}"><div class="crew-builder-top"><div class="crew-preview-crest"><img class="crew-preview-emblem" src="${emblemUrl(branding.emblem)}" alt=""></div><div class="crew-builder-heading"><span>ФЛОТ 0${slot} · ВАША КОМАНДА</span><strong class="crew-preview-name">${esc(defaultName)}</strong><small>Настройте свой знак и цвет</small></div><b class="crew-builder-index">0${slot}</b></div><div class="field crew-name-field"><label for="team${slot}">Название экипажа</label><input id="team${slot}" name="team${slot}" maxlength="40" value="${esc(defaultName)}" required autocomplete="off"></div><div class="crew-choice-row"><div><label class="choice-label">Эмблема</label><div class="emblem-picker">${emblems}</div></div><div><label class="choice-label">Цвет флота</label><div class="color-picker">${swatches}</div></div></div></section>`;
}
function updateCrewCustomizer(slot) {
  const builder = root.querySelector(`#crew-builder-${slot}`);
  if (!builder) return;
  const state = teamBrandingDraft[`team${slot}`];
  builder.dataset.color = state.color; builder.dataset.emblem = state.emblem; builder.style.setProperty('--crew-accent', CREW_COLORS[state.color]);
  const preview = builder.querySelector('.crew-preview-emblem'); if (preview) preview.src = emblemUrl(state.emblem);
  builder.querySelectorAll('[data-action="set-crew-color"]').forEach((button) => { const active = button.dataset.color === state.color; button.classList.toggle('is-selected', active); button.setAttribute('aria-pressed', String(active)); });
  builder.querySelectorAll('[data-action="set-crew-emblem"]').forEach((button) => { const active = button.dataset.emblem === state.emblem; button.classList.toggle('is-selected', active); button.setAttribute('aria-pressed', String(active)); });
}
function brandingFromInvite(raw) {
  try {
    const url = new URL(String(raw || ''), location.href);
    const params = new URLSearchParams(url.hash.replace(/^#/, ''));
    const team1 = cleanBranding({ color: params.get('team1Color'), emblem: params.get('team1Emblem') }, 1);
    const team2 = cleanBranding({ color: params.get('team2Color'), emblem: params.get('team2Emblem') }, 2);
    const hasSharedBranding = params.has('team1Color') || params.has('team1Emblem') || params.has('team2Color') || params.has('team2Emblem');
    if (hasSharedBranding) return { 1: team1, 2: team2 };
    const color = params.get('crewColor');
    const emblem = params.get('crewEmblem');
    if (!CREW_COLORS[color] && !CREW_EMBLEMS[emblem]) return null;
    return { 1: cleanBranding({ color, emblem }, 1), 2: cleanBranding({ color, emblem }, 2) };
  } catch { return null; }
}
function brandedInviteUrl(invite, slot) {
  const base = invite?.url || `${location.origin}${location.pathname}?role=invite`;
  if (!invite?.url && !invite?.token) return '';
  try {
    const url = new URL(base, location.href);
    if (!url.searchParams.has('role')) url.searchParams.set('role', 'invite');
    const params = new URLSearchParams(url.hash.replace(/^#/, ''));
    if (invite?.token) params.set('invite', invite.token);
    for (const teamSlot of [1, 2]) {
      const branding = getBrandingForSlot(teamSlot);
      params.set(`team${teamSlot}Color`, branding.color);
      params.set(`team${teamSlot}Emblem`, branding.emblem);
    }
    const crewBranding = getBrandingForSlot(slot);
    params.set('crewColor', crewBranding.color);
    params.set('crewEmblem', crewBranding.emblem);
    url.hash = params.toString();
    return url.href;
  } catch { return invite?.url || invite?.token || ''; }
}


const SOLO_PROFILE_KEY = 'sea_pirates_solo_profile_v1';
const SOLO_AVATARS = { captain: '⚓', navigator: '⌖', cartographer: '✦', raven: '♜' };
const SOLO_AVATAR_LABELS = { captain: 'Капитан', navigator: 'Навигатор', cartographer: 'Картограф', raven: 'Штурман' };
function freshSoloProfile() {
  return { teamName: 'Морские волки', playerName: 'Капитан', avatar: 'captain', branding: { color: 'tide', emblem: 'compass' } };
}
function loadSoloProfile() {
  const fallback = freshSoloProfile();
  try {
    const saved = JSON.parse(localStorage.getItem(SOLO_PROFILE_KEY) || 'null');
    if (!saved) return fallback;
    return {
      teamName: String(saved.teamName || fallback.teamName).slice(0, 40),
      playerName: String(saved.playerName || fallback.playerName).slice(0, 32),
      avatar: SOLO_AVATARS[saved.avatar] ? saved.avatar : fallback.avatar,
      branding: cleanBranding(saved.branding, 1)
    };
  } catch { return fallback; }
}
function persistSoloProfile(profile = aiGame?.profile) {
  if (!profile) return;
  try { localStorage.setItem(SOLO_PROFILE_KEY, JSON.stringify(profile)); } catch { /* local preferences are optional */ }
}
function soloCrestMarkup(branding, size = 'medium') {
  const safe = cleanBranding(branding, 1);
  return `<span class="team-crest team-crest--${size}" style="--crew-accent:${CREW_COLORS[safe.color]}"><img src="${emblemUrl(safe.emblem)}" alt="Эмблема команды"></span>`;
}
function soloPlayerBadge(profile, size = 'medium') {
  const symbol = SOLO_AVATARS[profile?.avatar] || SOLO_AVATARS.captain;
  return `<span class="solo-player-badge solo-player-badge--${size}" aria-label="Игрок: ${esc(profile?.playerName || 'Капитан')}">${symbol}</span>`;
}

function renderFleetSilhouette(length, count = 1, muted = false) { return `<div class="fleet-silhouette ${muted ? 'is-muted' : ''}"><img src="./assets/sea-pirates/ships/ship-${length}-classic.svg" alt="Корабль на ${length} клеток"><span>×${count}</span></div>`; }

function renderHome() {
  const invite = inviteFromUrl() ? location.href : '';
  root.innerHTML = `
    <div class="home-screen">
      <section class="home-hero">
        <div class="hero-scanlines"></div><div class="hero-gridlines"></div>
        <div class="hero-copy">
          <div class="hero-kicker"><span class="pulse-dot"></span> SEA PIRATES <i> / </i> GEOMETRY EXPEDITION</div>
          <h1><span class="hero-title-main">МОРСКОЙ</span><em>бой.</em></h1>
          <div class="hero-subline">Знания — твоя главная сила.</div>
          <p class="home-hero-copy">Собери экипаж. Выведи флот в открытое море. Найди корабли соперника и докажи каждый выстрел геометрией.</p>
          <div class="hero-cta-row"><a class="button button-primary hero-cta" href="#launch-deck">Выйти в море <span>↗</span></a><a class="hero-text-link" href="#how-it-works">Как устроена игра <span>↓</span></a></div>
          <div class="hero-metrics"><div><strong>02</strong><span>экипажа</span></div><div><strong>79</strong><span>вопросов</span></div><div><strong>10×10</strong><span>морская карта</span></div></div>
        </div>
        <div class="hero-art" aria-hidden="true"><div class="hero-art-glow"></div><img class="hero-ship-art" src="./assets/sea-pirates/hero/hero-seascape.svg" alt=""><span class="hero-orbit hero-orbit--one"></span><span class="hero-orbit hero-orbit--two"></span><div class="hero-coordinate hero-coordinate--top"><small>ТЕКУЩИЕ КООРДИНАТЫ</small><b>44° 06′ N</b><span>12° 34′ E</span></div><div class="hero-coordinate hero-coordinate--bottom"><small>МОРСКАЯ КАРТА</small><b>SECTOR 08</b><span>READY TO PLAY</span></div><div class="hero-compass"><span>N</span><b>✦</b><span>S</span></div></div>
        <div class="hero-bottomline"><span><i></i> СИСТЕМА ГОТОВА К ЗАПУСКУ</span><span>ПРИКЛЮЧЕНИЕ НАЧИНАЕТСЯ С ТВОЕГО РЕШЕНИЯ</span><span>EST. 2026</span></div>
      </section>

      <section class="launch-section" id="launch-deck">
        <div class="section-heading"><div><span class="eyebrow">ТВОЙ ПУНКТ ОТПРАВЛЕНИЯ</span><h2>Выбери свой <em>маршрут</em></h2></div><div class="section-heading-aside"><span>01 — СОЗДАТЬ</span><span>02 — ПРИСОЕДИНИТЬСЯ</span></div></div>
        <div class="launch-grid">
          <section class="entry-card entry-card--teacher">
            <div class="entry-card-head"><span class="entry-index">01</span><div><span class="entry-kicker">КАЮТА КАПИТАНА · HOST</span><h3>Собрать экипажи</h3><p>Создай комнату, придумай названия и настрой визуальный характер каждого флота.</p></div><span class="entry-corner-mark">⚓</span></div>
            ${!hasConfig() ? `<div class="notice warning"><strong>Подключение ещё не настроено.</strong><br>Проверьте <code>config.js</code>: необходимы URL проекта и публичный publishable key. Секретные ключи в браузер добавлять нельзя.</div>` : ''}
            <form id="createForm" class="create-form">
              <div class="crew-custom-grid">${renderCrewCustomizer(1, 'Геометры')}${renderCrewCustomizer(2, 'Стереометры')}</div>
              <div class="create-form-foot"><div class="form-foot-note"><span class="mini-lock">✦</span><span>У каждой команды будет своё персональное приглашение</span></div><button class="button button-primary button-full" type="submit" ${hasConfig() ? '' : 'disabled'}>Создать игровую комнату <span>↗</span></button></div>
            </form>
          </section>

          <section class="entry-card entry-card--team">
            <div class="entry-card-head"><span class="entry-index">02</span><div><span class="entry-kicker">ПРИСОЕДИНЕНИЕ · CREW ACCESS</span><h3>На борт, команда!</h3><p>Уже есть приглашение? Выбери свой экипаж и подключись к общей морской карте.</p></div><span class="entry-corner-mark">✦</span></div>
            <form id="joinForm" class="join-form">
              <label for="inviteToken">Персональная ссылка или код приглашения</label>
              <div class="join-input-wrap"><span class="join-input-icon">⌁</span><input id="inviteToken" name="inviteToken" placeholder="Вставь ссылку или токен" value="${esc(invite)}" required autocomplete="off"></div>
              <button class="button button-secondary button-full" type="submit" ${hasConfig() ? '' : 'disabled'}>Поднять паруса <span>↗</span></button>
            </form>
            <div class="join-visual"><div class="join-map-lines"></div><img src="./assets/sea-pirates/ships/ship-4-classic.svg" alt="Корабль экипажа"><div><b>YOUR CREW IS WAITING</b><span>Вход на борт открыт по личному приглашению</span></div><span class="join-visual-stamp">CREW<br>ACCESS</span></div>
            <div class="entry-footnote"><span>◈</span> Ссылка определяет твою роль и команду. Не пересылай её соперникам.</div>
          </section>
        </div>
        <section class="solo-mode-card">
          <div class="solo-mode-art"><img src="./assets/sea-pirates/ships/ship-4-classic.svg" alt="Галеон для одиночной экспедиции"><span class="solo-mode-ring"></span><b>VS<br>AI</b></div>
          <div class="solo-mode-copy"><span class="entry-kicker">ОДИНОЧНАЯ ЭКСПЕДИЦИЯ · OFFLINE MODE</span><h3>Выйти против компьютера</h3><p>Одна команда — против капитана с готовым флотом. Выбирай координаты, отвечай на вопросы с вариантами и сразу видь результат. Без регистрации, комнаты и второго устройства.</p><div class="solo-mode-meta"><span>✦ Локальная партия</span><span>✦ Автоматическая проверка</span><span>✦ Без Supabase</span></div></div>
          <button type="button" class="button button-primary solo-mode-launch" data-action="start-ai">Начать демо-партию <span>↗</span></button>
        </section>
      </section>

      <section class="how-section" id="how-it-works">
        <div class="how-title"><span class="eyebrow">THE EXPEDITION ROUTE</span><h2>Три шага до <em>победы</em></h2><p>Не просто морской бой. Каждый ход — маленькая геометрическая миссия.</p></div>
        <div class="how-grid"><article class="how-card"><span class="how-number">01</span><div class="how-icon how-icon--ship">⛵</div><h3>Собери флот</h3><p>Размести 10 кораблей на поле 10 × 10. Учитывай границы и дистанцию между судами.</p><span class="how-card-foot">BUILD YOUR FLEET ↗</span></article><article class="how-card"><span class="how-number">02</span><div class="how-icon how-icon--target">⌖</div><h3>Выбери координату</h3><p>Исследуй карту соперника, планируй атаку и отмечай свободные сектора.</p><span class="how-card-foot">FIND THE TARGET ↗</span></article><article class="how-card"><span class="how-number">03</span><div class="how-icon how-icon--answer">✧</div><h3>Докажи попадание</h3><p>Верный ответ на вопрос подтверждает попадание. Знания решают исход партии.</p><span class="how-card-foot">PROVE YOUR SHOT ↗</span></article></div>
      </section>
    </div>`;
}

function renderInviteRow(title, invite, slot) {
  const value = brandedInviteUrl(invite, slot) || 'Ссылка не сформирована';
  return `<div class="invite-row invite-row--slot-${slot}"><div class="invite-row-crest">${teamCrestMarkup(slot, 'small')}</div><div class="invite-row-copy"><strong>${esc(title)}</strong><code>${esc(value)}</code></div><button class="button button-copy" type="button" data-action="copy" data-copy="${esc(value)}" ${value.startsWith('Ссылка') ? 'disabled' : ''}>Копировать <span>↗</span></button></div>`;
}

function renderTeacher() {
  if (!snapshot) return '<div class="loading-panel"><span class="spinner"></span><p>Загружаем состояние комнаты…</p></div>';
  const game = snapshot.game || {};
  const teams = snapshot.teams || [];
  const pending = snapshot.pendingAttempt;
  const attempts = snapshot.attempts || [];
  const lastAttempt = attempts.at(-1);
  const isPending = Boolean(pending);
  const phase = game.phase;
  const teamCards = teams.map((team) => `
    <div class="team-card team-card--slot-${team.slot}" style="--crew-accent:${CREW_COLORS[getBrandingForSlot(team.slot).color]}">
      <div class="team-card-art">${teamCrestMarkup(team.slot, 'large')}<span class="team-slot-label">ФЛОТ 0${team.slot}</span><span class="team-card-watermark">${team.slot === 1 ? '01' : '02'}</span></div>
      <div class="team-card-main"><div class="team-card-top"><span class="team-card-status"><i></i>${team.connected ? 'На связи' : 'Не в сети'}</span><span class="status-chip ${team.fleetReady ? 'success' : 'warning'}">${team.fleetReady ? 'Готов' : 'Подготовка'}</span></div>
      <h3>${esc(team.name)}</h3>
      <div class="team-meta"><span>Учебные баллы</span><strong>${Number(team.score || 0)}</strong></div>
      <div class="team-meta"><span>Потеряно кораблей</span><strong>${Number(team.destroyedShips || 0)} / 10</strong></div></div>
    </div>`).join('');

  let workspace = '';
  if (isPending) {
    workspace = `<section class="card">
      <div class="top-actions"><div><span class="eyebrow">Требуется проверка</span><h2 class="section-title">Вопрос № ${esc(pending.questionNumber ?? pending.questionId)}</h2></div><span class="status-chip warning">Ожидает решения</span></div>
      <p class="small-note">Отвечает: <strong>${esc(teamName(pending.attackingTeamId))}</strong> · Координата: <strong>${esc(coordinateLabel(pending.rowNo, pending.colNo))}</strong></p>
      <div class="question-card"><div class="question-text">${esc(pending.prompt)}</div><div class="answer-key"><strong>Эталонный ответ</strong>${esc(pending.answerKey)}${pending.explanation ? `<p>${esc(pending.explanation)}</p>` : ''}</div></div>
      <p class="small-note">Выслушайте устный ответ команды и выберите результат проверки.</p>
      <div class="button-row"><button class="button button-success" data-action="judge" data-verdict="correct" ${snapshot.game?.isPaused ? 'disabled' : ''}>Ответ верный · +1 балл</button><button class="button button-danger" data-action="judge" data-verdict="incorrect" ${snapshot.game?.isPaused ? 'disabled' : ''}>Ответ неверный</button><button class="button button-secondary" data-action="judge" data-verdict="no_answer" ${snapshot.game?.isPaused ? 'disabled' : ''}>Ответ не дан</button></div>
    </section>`;
  } else if (phase === 'ready_to_start') {
    workspace = `<section class="card"><span class="eyebrow">Подготовка завершена</span><h2 class="section-title">Обе команды расставили корабли</h2><p class="page-subtitle">Можно запускать сражение. Первая команда будет выбрана сервером случайным образом.</p><button class="button button-success" data-action="start-game">Начать игру <span aria-hidden="true">↗</span></button></section>`;
  } else if (game.isPaused && !isPending) {
    workspace = `<section class="notice warning"><strong>Игра приостановлена.</strong><br>Команды не могут совершать игровые действия до продолжения партии.</section>`;
  } else if (phase === 'finished') {
    workspace = `<section class="card"><span class="eyebrow">Партия завершена</span><h2 class="page-heading">Победитель: ${esc(teamName(game.winnerTeamId))}</h2><p class="page-subtitle">Флот соперника полностью уничтожен.</p>${renderTeacherStats(teams, attempts)}</section>`;
  } else if (phase === 'cancelled') {
    workspace = `<section class="notice warning"><strong>Партия досрочно завершена.</strong><br>${esc(game.cancelReason || 'Завершена ведущим.')}</section>`;
  } else {
    workspace = `<section class="card"><span class="eyebrow">Состояние партии</span><h2 class="section-title">${esc(phaseLabel(phase))}</h2><p class="page-subtitle">Ожидаем следующее игровое действие.</p></section>`;
  }

  const controls = phase === 'active' || phase === 'pending_answer'
    ? `<div class="teacher-actions"><div class="button-row">${game.isPaused ? '<button class="button button-success" data-action="resume">Продолжить игру</button>' : '<button class="button button-secondary" data-action="pause">Пауза</button>'}<button class="button button-secondary" data-action="undo" ${lastAttempt && ['confirmed_hit','wrong_answer','no_answer'].includes(lastAttempt.result) && !isPending ? '' : 'disabled'}>Отменить последнее решение</button><button class="button button-danger" data-action="finish">Завершить досрочно</button></div></div>`
    : phase === 'paused' ? `<div class="teacher-actions"><div class="button-row"><button class="button button-success" data-action="resume">Продолжить игру</button><button class="button button-danger" data-action="finish">Завершить досрочно</button></div></div>` : '';

  return `<div class="teacher-screen">
    <header class="screen-intro screen-intro--teacher"><div class="screen-title-group"><span class="eyebrow">КАПИТАНСКИЙ МОСТИК · LIVE CONTROL</span><h1>Комната <em>${esc(game.roomCode || sessionData.roomCode || '')}</em></h1><p>Управление партией, два флота и решения ведущего — на одном командном мостике.</p></div><div class="room-status-plaque"><span>СТАТУС ЭКСПЕДИЦИИ</span><b class="status-chip ${game.isPaused ? 'warning' : phase === 'active' ? 'success' : 'info'}">${esc(game.isPaused ? 'Пауза' : phaseLabel(phase))}</b><small>SEA PIRATES · CONTROL ROOM</small></div></header>
    <div class="team-grid">${teamCards}</div>
    <div class="teacher-dashboard">
      <div class="teacher-primary">${workspace}${controls}</div>
      <aside class="teacher-secondary">
        ${renderInvitesIfAvailable()}
        <section class="card teacher-log"><div class="top-actions"><h2 class="section-title">Журнал игры</h2><span class="small-note">${attempts.length} событий</span></div>${renderAttempts(attempts)}</section>
      </aside>
    </div>
  </div>`;
}

function renderTeacherStats(teams, attempts) {
  return `<div class="team-grid">${teams.map((team) => {
    const own = attempts.filter((a) => a.attackingTeamId === team.id);
    const correct = own.filter((a) => a.result === 'confirmed_hit').length;
    const wrong = own.filter((a) => a.result === 'wrong_answer').length;
    const noAnswer = own.filter((a) => a.result === 'no_answer').length;
    const miss = own.filter((a) => a.result === 'miss').length;
    const total = correct + wrong + noAnswer;
    const accuracy = total ? Math.round(correct / total * 100) : 0;
    const branding = getBrandingForSlot(team.slot);
    return `<div class="team-card team-card--slot-${team.slot}" style="--crew-accent:${CREW_COLORS[branding.color]}"><div class="team-card-art">${teamCrestMarkup(team.slot, 'large')}<span class="team-slot-label">ФЛОТ 0${team.slot}</span></div><div class="team-card-main"><h3>${esc(team.name)}</h3><div class="mini-stat-grid"><div class="mini-stat"><strong>${team.score}</strong><span>Баллы</span></div><div class="mini-stat"><strong>${correct}</strong><span>Верно</span></div><div class="mini-stat"><strong>${wrong}</strong><span>Неверно</span></div><div class="mini-stat"><strong>${accuracy}%</strong><span>Точность</span></div></div><p class="small-note">Промахи: ${miss} · Без ответа: ${noAnswer}</p></div></div>`;
  }).join('')}</div>`;
}

function renderAttempts(attempts) {
  if (!attempts.length) return '<div class="empty-state"><strong>Пока нет игровых событий</strong>Журнал заполнится после первых выстрелов.</div>';
  const labels = { miss: 'Промах', pending: 'Ожидает ответа', confirmed_hit: 'Попадание подтверждено', wrong_answer: 'Ответ неверный', no_answer: 'Ответ не дан' };
  return `<div class="event-list">${[...attempts].reverse().slice(0, 12).map((a) => `<div class="event-row"><span class="event-time">${a.createdAt ? new Date(a.createdAt).toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'}) : '—'}</span><span class="event-text">${esc(teamName(a.attackingTeamId))} · ${esc(coordinateLabel(a.rowNo,a.colNo))}${a.questionId ? ` · вопрос №${esc(a.questionId)}` : ''}</span><span class="event-result">${esc(labels[a.result] || a.result)}</span></div>`).join('')}</div>`;
}

function renderInvitesIfAvailable() {
  if (sessionData.role !== 'teacher' || !sessionData.invites) return '';
  return `<section class="card invite-panel"><div class="top-actions"><h2 class="section-title">Приглашения команд</h2><span class="status-chip info">2 ссылки</span></div><div class="invite-list">${renderInviteRow('Команда 1', sessionData.invites.team1, 1)}${renderInviteRow('Команда 2', sessionData.invites.team2, 2)}</div><p class="small-note">Приглашения являются секретными. Отправьте каждое только соответствующей команде.</p></section>`;
}

function renderTeam() {
  if (!snapshot) return '<div class="loading-panel"><span class="spinner"></span><p>Поднимаем паруса…</p></div>';
  const game = snapshot.game || {};
  const ownTeam = getOwnTeam();
  const opponent = getOpponentTeam();
  const phase = game.phase;
  const name = ownTeam?.name || 'Ваш экипаж';
  const slot = ownTeam?.slot || 1;
  const pendingQuestion = snapshot.pendingQuestion;
  const statusClass = phase === 'active' ? 'success' : phase === 'finished' ? 'success' : 'info';
  const teamHeading = (kicker, description, status) => `<header class="screen-intro screen-intro--team"><div class="screen-title-group"><span class="eyebrow">${esc(kicker)}</span><div class="team-title-row">${teamCrestMarkup(slot, 'hero')}<div><h1>${esc(name)}</h1><p>${esc(description)}</p></div></div></div><div class="team-heading-status"><span>ROOM ${esc(game.roomCode || '')}</span><b class="status-chip ${statusClass}">${esc(status)}</b><small>CREW ${String(slot).padStart(2,'0')} · SEA PIRATES</small></div></header>`;

  if (phase === 'waiting_for_teams') {
    return `<div class="team-screen">${teamHeading('CREW CONNECTED · ПОИСК СОПЕРНИКА', 'Твой экипаж на борту. Ждём второй флот — затем откроется верфь.', 'Ожидание соперника')}<section class="waiting-room-panel"><div class="waiting-illustration"><img src="./assets/sea-pirates/hero/hero-seascape.svg" alt=""><span class="waiting-beacon">●</span></div><div class="waiting-copy"><span class="eyebrow">THE CREW IS ASSEMBLING</span><h2>Море пока <em>спокойно</em></h2><p>Как только соперник подключится, обе команды перейдут к расстановке кораблей.</p><div class="waiting-pulse"><i></i><span>Ожидаем подключения второго флота…</span></div></div><div class="waiting-team-list">${renderTeamCards(snapshot.teams)}</div></section></div>`;
  }

  if (phase === 'placement' || phase === 'ready_to_start') {
    const ready = Boolean(ownTeam?.fleetReady);
    if (ready) return `<div class="team-screen">${teamHeading('FLEET READY · ГОТОВНОСТЬ ПОДТВЕРЖДЕНА', 'Твой флот сохранён и готов к выходу. Осталось дождаться команды ведущего.', 'Флот готов')}<section class="ready-panel"><div class="ready-panel-art"><img src="./assets/sea-pirates/ships/ship-4-classic.svg" alt=""></div><div><span class="eyebrow">FLEET LOCKED · 20 / 20 CELLS</span><h2>Флот построен.<br><em>Курс задан.</em></h2><p>Ведущий увидит подтверждение и запустит партию, когда оба экипажа будут готовы.</p></div><div class="ready-side"><span class="ready-check">✓</span><b>ГОТОВЫ К СТАРТУ</b><small>10 КОРАБЛЕЙ · 20 КЛЕТОК</small></div></section><div class="team-grid">${renderTeamCards(snapshot.teams)}</div></div>`;
    if (!placementShips.length && snapshot.ownFleet?.length) placementShips = snapshot.ownFleet.map((s) => ({ length: Number(s.length), orientation: s.orientation, startRow: Number(s.startRow), startCol: Number(s.startCol) }));
    return renderPlacement(name, snapshot, placementShips);
  }

  const scores = `<div class="score-strip"><div class="score-box score-box--primary"><span class="score-kicker">ВАШИ БАЛЛЫ</span><strong>${Number(ownTeam?.score || 0)}</strong><span>учебный счёт</span></div><div class="score-box"><span class="score-kicker">ФЛОТ СОПЕРНИКА</span><strong>${Math.max(0, 10 - Number(opponent?.destroyedShips || 0))}<small> / 10</small></strong><span>кораблей осталось</span></div><div class="score-box"><span class="score-kicker">ВАША ТОЧНОСТЬ</span><strong>${(snapshot.ownShots || []).filter((s) => s.result === 'confirmed_hit').length}</strong><span>подтверждённых попаданий</span></div></div>`;
  const ownFleet = snapshot.ownFleet || [];
  const incomingMarkers = snapshot.incomingShots || [];
  const ownMarkers = (snapshot.ownShots || []).filter((s) => ['miss','confirmed_hit'].includes(s.result));
  const active = canFire();
  const targetBoard = boardHTML({ title: `Поле команды «${opponent?.name || 'Соперник'}»`, mode: 'target', markers: ownMarkers, disabled: !active, selected: selectedShot });
  const ownBoard = boardHTML({ title: 'Ваш флот', mode: 'own', ships: ownFleet, markers: incomingMarkers, disabled: true });
  let statusBlock = '';
  if (phase === 'finished') statusBlock = `<div class="notice success"><strong>Экспедиция завершена!</strong><br>Победила команда «${esc(teamName(game.winnerTeamId))}».</div>`;
  else if (phase === 'cancelled') statusBlock = '<div class="notice warning"><strong>Партия завершена досрочно.</strong></div>';
  else if (phase === 'paused' || game.isPaused) statusBlock = '<div class="notice warning"><strong>Капитан приостановил игру.</strong><br>Дождитесь продолжения партии.</div>';
  else if (pendingQuestion) statusBlock = renderTeamQuestion(pendingQuestion);
  else if (phase === 'pending_answer') statusBlock = '<div class="notice warning"><strong>Соперник отвечает на вопрос.</strong><br>Ждём решения ведущего.</div>';
  else if (active) statusBlock = '<div class="turn-banner turn-banner--active"><span class="turn-banner-icon">⌖</span><div><b>Ваш ход — выбирайте цель</b><small>Нажмите на свободную координату поля соперника.</small></div><span class="turn-signal"><i></i> YOUR TURN</span></div>';
  else statusBlock = `<div class="turn-banner"><span class="turn-banner-icon">◷</span><div><b>Ход команды «${esc(opponent?.name || 'Соперник')}»</b><small>Ожидайте результата выстрела соперника.</small></div><span class="turn-signal">WAITING</span></div>`;

  const shotControls = active && selectedShot ? `<div class="card selected-coordinate"><div class="selected-coordinate-top"><div><span class="eyebrow">TARGET LOCKED · КООРДИНАТА ВЫБРАНА</span><h2>${esc(selectedShot.coordinate || coordinateLabel(selectedShot.rowNo, selectedShot.colNo))}</h2><p>${esc(coordinateDescription(selectedShot.rowNo, selectedShot.colNo))}</p></div><button class="button button-ghost" data-action="clear-shot">Изменить ↺</button></div><button class="button button-primary button-full" data-action="fire-shot">Подтвердить выстрел <span>↗</span></button></div>` : '';
  const finalBlock = phase === 'finished' ? `<section class="card"><h2 class="section-title">Итоги партии</h2><div class="team-grid">${renderTeamCards(snapshot.teams)}</div></section>` : '';
  return `<div class="team-screen">
    <header class="team-game-header"><div class="team-game-identity">${teamCrestMarkup(slot, 'hero')}<div><span class="eyebrow">ROOM ${esc(game.roomCode || '')} · LIVE EXPEDITION</span><h1>${esc(name)}</h1><span class="team-game-opponent">Соперник: ${esc(opponent?.name || 'Ожидается')}</span></div></div><div class="team-heading-status"><span>СТАТУС ЭКИПАЖА</span><b class="status-chip ${active ? 'success' : 'info'}">${esc(phaseLabel(phase))}</b><small>FLEET ${String(slot).padStart(2,'0')}</small></div></header>
    ${scores}${statusBlock}<div class="board-layout board-layout--battle">${ownBoard}${targetBoard}</div>${shotControls}
    <section class="card team-shot-history"><div class="section-bar"><div><span class="eyebrow">VOYAGE LOG · YOUR SHOTS</span><h2>Журнал выстрелов</h2></div><span class="history-count">${(snapshot.ownShots || []).length} событий</span></div>${renderTeamShots(snapshot.ownShots || [])}</section>${finalBlock}
  </div>`;
}

function renderTeamCards(teams = []) {
  return teams.map((team) => {
    const branding = getBrandingForSlot(team.slot);
    return `<div class="team-card team-card--slot-${team.slot}" style="--crew-accent:${CREW_COLORS[branding.color]}">
      <div class="team-card-art">${teamCrestMarkup(team.slot, 'large')}<span class="team-slot-label">ФЛОТ 0${team.slot}</span><span class="team-card-watermark">0${team.slot}</span></div>
      <div class="team-card-main"><div class="team-card-top"><span class="team-card-status"><i></i>${team.connected ? 'На связи' : 'Ожидает'}</span><span class="status-chip ${team.fleetReady ? 'success' : team.connected ? 'info' : 'warning'}">${team.fleetReady ? 'Флот готов' : team.connected ? 'Подключена' : 'Ожидает'}</span></div><h3>${esc(team.name)}</h3><div class="team-meta"><span>Учебные баллы</span><strong>${Number(team.score || 0)}</strong></div></div>
    </div>`;
  }).join('');
}

function sameFleetLayout(draft, persisted) {
  if (!Array.isArray(draft) || !Array.isArray(persisted) || draft.length !== 10 || persisted.length !== 10) return false;
  const key = (ship) => `${Number(ship.length)}:${ship.orientation}:${Number(ship.startRow)}:${Number(ship.startCol)}`;
  const left = draft.map(key).sort();
  const right = persisted.map(key).sort();
  return left.every((value, index) => value === right[index]);
}

function renderPlacement(name, state, ships) {
  const ownTeam = state.teams?.find((team) => team.id === sessionData?.teamId) || null;
  const teamLabel = ownTeam?.slot ? `ФЛОТ 0${ownTeam.slot}` : 'ВАШ ЭКИПАЖ';
  const validation = ships.length === 10 ? validateFleetPlacement(ships) : { valid: false, errors: [] };
  const isSaved = sameFleetLayout(ships, state.ownFleet || []);
  const counts = { 4: 0, 3: 0, 2: 0, 1: 0 };
  for (const ship of ships) counts[ship.length] = (counts[ship.length] || 0) + 1;
  const complete = Object.entries(EXPECTED_COUNTS).every(([length, count]) => counts[length] === count);
  const shipList = ships.map((ship, index) => `<span class="placed-ship-chip">${renderFleetSilhouette(ship.length, 1, false)}<b>${ship.length} кл.</b><small>${ship.orientation === 'horizontal' ? 'горизонтально' : 'вертикально'}</small><button type="button" data-action="remove-ship" data-index="${index}" aria-label="Удалить корабль">×</button></span>`).join('');
  const board = boardHTML({ title: 'Карта вашего флота', mode: 'placement', ships, disabled: false });
  const totalCells = ships.reduce((sum,s)=>sum+s.length,0);
  const errorText = ships.length === 10 && !validation.valid ? validation.errors.map((e) => e.message).join(' ') : '';
  const shipOptions = [4,3,2,1].map((length) => {
    const count = counts[length] || 0;
    const cap = EXPECTED_COUNTS[length];
    return `<button type="button" class="ship-pick ${selectedShipLength === length ? 'is-active' : ''} ${count >= cap ? 'is-complete' : ''}" data-action="select-ship-size" data-length="${length}" aria-pressed="${selectedShipLength === length}"><img src="./assets/sea-pirates/ships/ship-${length}-classic.svg" alt=""><span class="ship-pick-meta"><b>${length} ${length === 1 ? 'клетка' : 'клетки'}</b><small>${count} / ${cap} размещено</small></span><i>${count >= cap ? '✓' : '+'}</i></button>`;
  }).join('');
  return `<div class="placement-screen">
    <header class="screen-intro screen-intro--team"><div class="screen-title-group"><span class="eyebrow">${esc(teamLabel)} · PREPARE YOUR FLEET</span><div class="team-title-row">${teamCrestMarkup(ownTeam?.slot || 1, 'hero')}<div><h1>Расставь свой <em>флот</em></h1><p>Выбери класс корабля и направление, затем отметь начальную клетку на карте. Корабли не должны соприкасаться даже по диагонали.</p></div></div></div><div class="placement-progress-plaque"><span>ГОТОВНОСТЬ ФЛОТА</span><strong>${ships.length}<small> / 10</small></strong><div class="progress-track"><i style="width:${Math.min(100,ships.length/10*100)}%"></i></div><small>${totalCells} ИЗ 20 КЛЕТОК</small></div></header>
    <div class="placement-workspace">
      <section class="placement-map-panel">
        <div class="placement-toolbar"><div><span class="eyebrow">SHIPYARD · КОНСТРУКТОР ФЛОТА</span><h2>Выбери корабль</h2></div><div class="orientation-toggle"><button type="button" class="${selectedOrientation === 'horizontal' ? 'is-active' : ''}" data-action="select-ship-orientation" data-orientation="horizontal" aria-pressed="${selectedOrientation === 'horizontal'}">↔ <span>Горизонтально</span></button><button type="button" class="${selectedOrientation === 'vertical' ? 'is-active' : ''}" data-action="select-ship-orientation" data-orientation="vertical" aria-pressed="${selectedOrientation === 'vertical'}">↕ <span>Вертикально</span></button></div></div>
        <div class="ship-selector">${shipOptions}</div>
        ${board}
        <div class="placement-guidance"><span class="guidance-icon">⌖</span><div><b>Как разместить корабль</b><p>Нажми на свободную клетку — от неё начнётся корабль выбранного размера. Неподходящие позиции будут отклонены автоматически.</p></div><span class="guidance-key">CLICK TO DEPLOY</span></div>
        ${shipList ? `<div class="placed-fleet-list"><div class="subsection-label">РАЗМЕЩЁННЫЙ СОСТАВ <span>${ships.length} / 10</span></div><div class="placed-ship-chips">${shipList}</div></div>` : ''}
        ${errorText ? `<div class="notice danger">${esc(errorText)}</div>` : ''}
        <div class="placement-actions"><button class="button button-secondary" data-action="random-fleet"><span>✦</span> Сгенерировать флот</button><button class="button button-ghost" data-action="clear-fleet">Очистить карту</button></div>
      </section>
      <aside class="fleet-summary-panel">
        <div class="fleet-summary-top"><span class="eyebrow">FLEET MANIFEST · 01</span><div class="fleet-summary-crest">${teamCrestMarkup(ownTeam?.slot || 1, 'large')}</div><h2>Состав <em>эскадры</em></h2><p>Точный состав флота перед выходом в море.</p></div>
        <div class="fleet-manifest">${[4,3,2,1].map((length) => `<div class="manifest-row"><div class="manifest-ship">${renderFleetSilhouette(length, 1, false)}</div><div class="manifest-info"><b>${length}-клеточный корабль</b><span>${counts[length] || 0} из ${EXPECTED_COUNTS[length]} на позиции</span><div class="manifest-dots">${Array.from({length:EXPECTED_COUNTS[length]}, (_,i)=>`<i class="${i < (counts[length]||0) ? 'is-filled' : ''}"></i>`).join('')}</div></div></div>`).join('')}</div>
        <div class="fleet-total"><div><span>Занято клеток</span><strong>${totalCells} <small>/ 20</small></strong></div><div class="fleet-total-track"><i style="width:${Math.min(100,totalCells/20*100)}%"></i></div></div>
        ${isSaved ? `<div class="notice success"><strong>Флот сохранён.</strong><br>Проверь карту и подтверди готовность. После подтверждения изменить размещение нельзя.</div><button class="button button-primary button-full" style="margin-top:14px" data-action="confirm-fleet">Подтвердить готовность <span>↗</span></button>` : `<button class="button button-primary button-full" data-action="save-fleet" ${complete && validation.valid ? '' : 'disabled'}>Сохранить флот <span>↗</span></button><p class="fleet-footnote">Сохранение не начинает партию. После него нужно отдельно подтвердить готовность.</p>`}
      </aside>
    </div>
  </div>`;
}

function renderTeamQuestion(question) {
  return `<section class="question-card question-card--crew"><div class="question-banner"><div class="question-banner-icon">?</div><div><span class="eyebrow">DIRECT HIT · ${esc(coordinateLabel(question.rowNo, question.colNo))}</span><h2>Попадание! Время доказать его</h2></div><span class="status-chip warning">Ждёт капитана</span></div><div class="question-paper"><span class="question-paper-label">GEOMETRY CHALLENGE · ВОПРОС № ${esc(question.questionNumber ?? question.questionId)}</span><div class="question-text">${esc(question.prompt)}</div><div class="question-paper-seal">✦</div></div><div class="notice">Обсудите ответ экипажем и сообщите его ведущему. Попадание и балл фиксируются только после подтверждения учителя.</div></section>`;
}

function renderTeamShots(shots) {
  if (!shots.length) return '<div class="empty-state"><strong>Выстрелов пока нет</strong>После первого хода здесь появится история.</div>';
  const labels = { miss: 'Промах · ход сопернику', confirmed_hit: 'Попадание подтверждено · +1', wrong_answer: 'Ответ неверный · повторная попытка возможна', no_answer: 'Ответ не дан · повторная попытка возможна', pending: 'Ожидает ответа' };
  return `<div class="event-list">${[...shots].reverse().slice(0,8).map((shot) => `<div class="event-row"><span class="event-time">${esc(coordinateLabel(shot.rowNo,shot.colNo))}</span><span class="event-text">${esc(labels[shot.result] || shot.result)}</span><span class="event-result">${shot.questionId ? `№${shot.questionId}` : ''}</span></div>`).join('')}</div>`;
}

const DEMO_CATEGORIES = [
  {
    id: 'preparation', label: 'Подготовка', caption: 'От входа в платформу до начала партии',
    stages: [
      { id: 'home', nav: 'Главный экран', title: 'Вход в игру начинается с выбора роли',
        summary: 'На главной странице учитель создаёт комнату, а команды подключаются по персональным приглашениям. Для демонстрации мы сразу показываем уже созданную комнату — без повторения формы и реального подключения.',
        role: 'Общий экран', status: 'До подключения', focus: ['Два независимых сценария: создание комнаты учителем и вход команды.', 'В комнате участвуют две команды и отдельный ведущий.', 'Банк из 79 карточек встроен в игровой процесс.'],
        interaction: 'Это стартовый экран реального приложения. Формы в демо показаны как макет: они не создают комнату и не отправляют запросы.',
        screen: 'home' },
      { id: 'room', nav: 'Комната и приглашения', title: 'Учитель создаёт комнату и получает приглашения',
        summary: 'После создания комнаты появляется панель ведущего: названия команд, код комнаты и две персональные ссылки. Каждое приглашение предназначено только для своей роли.',
        role: 'Ведущий · учитель', status: 'Комната создана', focus: ['Учитель автоматически получает роль ведущего.', 'Для каждой команды формируется отдельное приглашение.', 'Коды не являются общими: приглашение одной команды нельзя передавать другой.'],
        interaction: 'Обрати внимание на три точки входа: ведущий, команда 1 и команда 2. В демо отображаются условные коды, они не действуют.', screen: 'room' },
      { id: 'join', nav: 'Подключение команд', title: 'Две команды входят в одну комнату с разных устройств',
        summary: 'После перехода по своим приглашениям участники видят только свой экран. Ведущий наблюдает подключения и готовность обеих команд.',
        role: 'Команда 1 · Команда 2', status: 'Обе команды на связи', focus: ['Каждая команда получает собственную анонимную сессию.', 'Подключение второй команды открывает этап расстановки.', 'Участники не должны обмениваться сессионными данными.'],
        interaction: 'Переключись между карточками команд: это отдельные устройства, но одна общая игровая комната.', screen: 'join' },
      { id: 'placement', nav: 'Расстановка флота', title: 'Команда размещает корабли на своём поле 10 × 10',
        summary: 'Каждая команда размещает полный флот. Клиент проверяет число кораблей, границы поля и запрет соприкосновения, включая диагонали. После сохранения участник подтверждает готовность.',
        role: 'Команда · экран подготовки', status: 'Флот размещён', focus: ['1 четырёхклеточный, 2 трёхклеточных, 3 двухклеточных и 4 одноклеточных.', 'Всего 10 кораблей и 20 клеток.', 'Корабли не соприкасаются даже углами.'],
        interaction: 'Поле и счётчики воспроизводят экран расстановки из приложения. Это уже сохранённое демонстрационное состояние.', screen: 'placement' },
      { id: 'ready', nav: 'Готовность и запуск', title: 'Ведущий видит готовность обеих команд и запускает партию',
        summary: 'Когда оба флота подтверждены, ведущий получает возможность начать игру. Начальная команда определяется сервером; в демо показан момент перед стартом.',
        role: 'Ведущий · перед началом', status: 'Обе команды готовы', focus: ['Статусы команд обновляются на панели ведущего.', 'Расстановка после подтверждения блокируется.', 'Запуск переводит игровую комнату в активную фазу.'],
        interaction: 'Кнопка «Начать игру» показана как элемент интерфейса, но не запускает настоящую партию.', screen: 'ready' }
    ]
  },
  {
    id: 'gameplay', label: 'Игровой цикл', caption: 'От выбора клетки до результата ответа',
    stages: [
      { id: 'turn', nav: 'Экран команды', title: 'Во время игры команда видит два поля и текущий ход',
        summary: 'Команда одновременно видит собственный флот и поле атаки соперника. На экране отображаются баллы, статус хода и история своих выстрелов.',
        role: 'Команда «Геометры»', status: 'Ваш ход', focus: ['Своё поле показывает корабли и подтверждённые результаты.', 'Поле соперника не раскрывает расположение его флота.', 'Координата выбирается в формате «буква столбца + номер строки».'],
        interaction: 'Нажми на любую свободную клетку поля атаки справа. Внизу появится выбранная координата, как в реальном интерфейсе. Выстрел не отправляется.', screen: 'turn' },
      { id: 'question', nav: 'Вопрос команде', title: 'При попадании вопрос видит только атакующая команда',
        summary: 'Если сервер определяет попадание, он создаёт ожидающую попытку и передаёт вопрос атакующей команде. Соперник получает только нейтральный статус ожидания.',
        role: 'Команда 1 · команда 2', status: 'Ожидается ответ', focus: ['Атакующая команда получает текст вопроса.', 'Команда-соперник не видит вопрос и координату текущего попадания.', 'Ответ команда сообщает устно; решение фиксирует ведущий.'],
        interaction: 'Слева показан экран отвечающей команды, справа — экран соперника в этот же момент. Сравни, какая информация доступна каждой роли.', screen: 'question' },
      { id: 'review', nav: 'Проверка ведущим', title: 'Ведущий видит вопрос, эталонный ответ и принимает решение',
        summary: 'У ведущего есть отдельный экран текущей попытки. Он видит отвечающую команду, координату, формулировку вопроса, эталонный ответ и пояснение.',
        role: 'Ведущий · проверка ответа', status: 'Требуется решение', focus: ['Вопрос и ключ ответа доступны ведущему.', 'Есть три вердикта: верно, неверно, ответ не дан.', 'Только решение ведущего меняет итог попытки.'],
        interaction: 'Нажми один из трёх вердиктов. Здесь меняется только демонстрационный сценарий; запрос на сервер не отправляется.', screen: 'review' },
      { id: 'result', nav: 'Результат ответа', title: 'Результат ответа определяет попадание, балл и следующий ход',
        summary: 'Правильный ответ подтверждает попадание и начисляет один балл. Неверный ответ или отсутствие ответа отменяет попадание: корабль не повреждается, координата остаётся доступной для повторной попытки позже.',
        role: 'Обновление для всех ролей', status: 'Результат зафиксирован', focus: ['Верно: клетка отмечается попаданием, +1 балл, команда продолжает ход.', 'Неверно / нет ответа: клетка не повреждена, балл не начисляется, ход переходит сопернику.', 'Промах: вопрос не выдаётся, ход сразу переходит сопернику.'],
        interaction: 'Выбери вариант ответа. Демонстрация покажет соответствующий экранный результат и изменение статуса клетки.', screen: 'result' }
    ]
  },
  {
    id: 'control', label: 'Управление и итоги', caption: 'Инструменты учителя и завершение партии',
    stages: [
      { id: 'teacher', nav: 'Панель ведущего', title: 'Учитель управляет ходом партии из одной панели',
        summary: 'Панель ведущего объединяет состояние команд, текущую фазу, инструменты управления, статистику и журнал событий. Учитель не управляет действиями учеников вручную — он подтверждает только педагогически значимый результат ответа.',
        role: 'Ведущий · во время партии', status: 'Игра идёт', focus: ['Пауза и продолжение временно блокируют / открывают игровые действия.', 'Отмена доступна только для последнего решения, если после него не было нового действия.', 'Досрочное завершение не присваивает победителя.'],
        interaction: 'Нажми «Пауза» и «Продолжить» в демонстрационной панели. Состояние изменится только в этом макете.', screen: 'teacher' },
      { id: 'summary', nav: 'Статистика и итог', title: 'После партии видны результат и история ответов',
        summary: 'Победитель определяется полным уничтожением флота соперника, а не количеством баллов. Баллы и журнал помогают оценить учебную активность команд.',
        role: 'Ведущий · итог партии', status: 'Партия завершена', focus: ['Победа — после уничтожения всего флота соперника.', 'Баллы отражают число подтверждённых правильных ответов.', 'Статистика показывает верные, неверные ответы, отсутствие ответа и промахи.'],
        interaction: 'Показан пример итоговой панели. Числа и название победителя — демонстрационные, не данные вашей тестовой комнаты.', screen: 'summary' }
    ]
  },
  {
    id: 'project', label: 'Технологии и разработка', caption: 'Как устроен продукт и что было сделано',
    stages: [
      { id: 'architecture', nav: 'Техническая архитектура', title: 'Три интерфейса связаны общей серверной логикой',
        summary: 'Браузер отвечает за отображение и действия пользователя. Edge Function проверяет сессию и передаёт команды серверным RPC. PostgreSQL хранит единое состояние, а private Realtime синхронизирует экраны.',
        role: 'Архитектура платформы', status: 'Сетевая модель', focus: ['Frontend: HTML, CSS, JavaScript.', 'Supabase Auth, Edge Function, PostgreSQL и атомарные RPC.', 'Private Realtime и ролевое разграничение данных.'],
        interaction: 'Схема показывает путь команды и разделение доступа. Секретные ключи находятся только на серверной стороне.', screen: 'architecture' },
      { id: 'development', nav: 'Этапы разработки', title: 'Проект прошёл путь от методики до проверенного прототипа',
        summary: 'Разработка велась поэтапно: сначала были согласованы учебная задача и бумажная механика, затем выверен контент, спроектированы экраны и роли, реализованы клиент, сервер и сетевое взаимодействие.',
        role: 'Путь проекта', status: 'Результат разработки', focus: ['Методическая проработка и уточнение правил.', 'Редактура 79 карточек и эталонных ответов.', 'Проектирование интерфейсов, игровой логики и базы данных.', 'Реализация Supabase, Edge Function и Realtime.', 'Проверка трёх ролей и игровых сценариев.'],
        interaction: 'В конце этапа открой инфографику проекта: её можно показать отдельно или включить в презентацию.', screen: 'development' }
    ]
  }
];
const DEMO_STAGES = DEMO_CATEGORIES.flatMap((category) => category.stages.map((stage) => ({ ...stage, categoryId: category.id, categoryLabel: category.label, categoryCaption: category.caption })));
const DEMO_FLEET = [
  { length: 4, orientation: 'horizontal', startRow: 2, startCol: 1 },
  { length: 3, orientation: 'vertical', startRow: 2, startCol: 6 },
  { length: 3, orientation: 'horizontal', startRow: 6, startCol: 1 },
  { length: 2, orientation: 'vertical', startRow: 7, startCol: 8 },
  { length: 2, orientation: 'horizontal', startRow: 10, startCol: 1 },
  { length: 2, orientation: 'vertical', startRow: 2, startCol: 10 },
  { length: 1, orientation: 'horizontal', startRow: 5, startCol: 10 },
  { length: 1, orientation: 'horizontal', startRow: 9, startCol: 5 },
  { length: 1, orientation: 'horizontal', startRow: 4, startCol: 4 },
  { length: 1, orientation: 'horizontal', startRow: 10, startCol: 8 }
];

function demoShipCells(ships) {
  const cells = new Map();
  for (const ship of ships) {
    const orientation = ship.orientation === 'vertical' ? 'vertical' : 'horizontal';
    for (let i = 0; i < ship.length; i += 1) {
      const row = ship.startRow + (orientation === 'vertical' ? i : 0);
      const col = ship.startCol + (orientation === 'horizontal' ? i : 0);
      const part = ship.length === 1 ? 'single' : i === 0 ? 'bow' : i === ship.length - 1 ? 'stern' : 'body';
      cells.set(`${row}:${col}`, { orientation, part, length: ship.length });
    }
  }
  return cells;
}

function demoBoardHTML({ title, mode = 'own', ships = [], markers = [], selected = null, clickable = false }) {
  const shipCells = demoShipCells(ships);
  const markerMap = new Map(markers.map((item) => [`${item.rowNo}:${item.colNo}`, item.result]));
  const modeName = mode === 'target' ? 'СЕКТОР ЦЕЛИ' : mode === 'placement' ? 'ВЕРФЬ · РАССТАНОВКА' : 'ВАШ ФЛОТ';
  let html = `<section class="board-card board-card--${mode} demo-app-board"><div class="board-header"><div class="board-title-wrap"><span class="board-index">${mode === 'target' ? '02' : '01'}</span><div><span class="board-overline">${modeName}</span><h3>${esc(title)}</h3></div></div><span class="board-coordinate-stamp">10 × 10</span></div><div class="board-wrap"><div class="board"><span class="board-label board-corner">N</span>`;
  for (const label of COLUMN_LABELS) html += `<span class="board-label board-col-label">${label}</span>`;
  for (let rowNo = 1; rowNo <= 10; rowNo += 1) {
    html += `<span class="board-label board-row-label">${rowNo}</span>`;
    for (let colNo = 1; colNo <= 10; colNo += 1) {
      const key = `${rowNo}:${colNo}`;
      const marker = markerMap.get(key);
      const ship = shipCells.get(key);
      const isSelected = selected?.rowNo === rowNo && selected?.colNo === colNo;
      const classes = ['cell'];
      if ((mode === 'own' || mode === 'placement') && ship) classes.push('ship', `ship-${ship.orientation}`, `ship-${ship.part}`, `ship-size-${ship.length}`);
      if (marker === 'miss') classes.push('miss');
      if (marker === 'confirmed_hit') classes.push('hit');
      if (isSelected) classes.push('selected');
      const symbol = marker === 'miss' ? '·' : marker === 'confirmed_hit' ? '×' : '';
      const coordinate = coordinateLabel(rowNo, colNo);
      const attrs = clickable
        ? `data-action="demo-select-cell" data-row="${rowNo}" data-col="${colNo}" aria-label="Выбрать ${coordinate}" title="${coordinate}"`
        : `disabled title="${coordinate}" aria-label="${coordinate}"`;
      html += `<button type="button" class="${classes.join(' ')}" ${attrs}><span class="cell-symbol">${symbol}</span></button>`;
    }
  }
  html += `</div></div><div class="board-legend"><span class="legend-dot"><i class="legend-symbol legend-ship"></i> Корабль</span><span class="legend-dot"><i class="legend-symbol hit"></i> Попадание</span><span class="legend-dot"><i class="legend-symbol miss"></i> Промах</span></div></section>`;
  return html;
}

function demoScreenFrame({ role, status, title, subtitle, content }) {
  return `<div class="demo-app-window">
    <div class="demo-window-top"><span class="demo-window-dots"><i></i><i></i><i></i></span><b>SEA PIRATES <span>/ ДЕМО-СЕССИЯ</span></b><span class="demo-window-lock">ДАННЫЕ НЕ СОХРАНЯЮТСЯ</span></div>
    <div class="demo-window-body">
      <div class="top-actions demo-real-top"><div><span class="eyebrow">${esc(role)}</span><h2 class="page-heading">${esc(title)}</h2><p class="page-subtitle">${esc(subtitle)}</p></div><span class="status-chip info">${esc(status)}</span></div>
      ${content}
    </div>
  </div>`;
}

function demoTeamCard(slot, name, ready, score = 0, destroyed = 0) {
  const color = slot === 1 ? CREW_COLORS.tide : CREW_COLORS.coral;
  const emblem = slot === 1 ? 'compass' : 'kraken';
  return `<div class="team-card team-card--slot-${slot}" style="--crew-accent:${color}"><div class="team-card-art"><span class="team-crest team-crest--large" style="--crew-accent:${color}"><img src="${emblemUrl(emblem)}" alt=""></span><span class="team-slot-label">ФЛОТ 0${slot}</span><span class="team-card-watermark">0${slot}</span></div><div class="team-card-main"><div class="team-card-top"><span class="team-card-status"><i></i>На связи</span><span class="status-chip ${ready ? 'success' : 'warning'}">${ready ? 'Флот готов' : 'Ожидает'}</span></div><h3>${esc(name)}</h3><div class="team-meta"><span>Учебные баллы</span><strong>${score}</strong></div><div class="team-meta"><span>Потеряно кораблей</span><strong>${destroyed} / 10</strong></div></div></div>`;
}

function renderDemoScreen(stage) {
  const ownFleet = DEMO_FLEET;
  const ownMarkers = [
    { rowNo: 3, colNo: 2, result: 'miss' },
    { rowNo: 2, colNo: 1, result: 'confirmed_hit' },
    { rowNo: 7, colNo: 8, result: 'confirmed_hit' },
    { rowNo: 8, colNo: 9, result: 'miss' }
  ];
  const targetMarkers = [
    { rowNo: 1, colNo: 2, result: 'miss' },
    { rowNo: 4, colNo: 3, result: demoVerdict === 'correct' ? 'confirmed_hit' : 'miss' },
    { rowNo: 7, colNo: 6, result: 'confirmed_hit' }
  ];
  const inviteRows = `<div class="invite-list"><div class="invite-row"><div><strong>Команда 1 · Геометры</strong><code>DEMO-TEAM-01 · условное приглашение</code></div><span class="status-chip info">Ссылка 1</span></div><div class="invite-row"><div><strong>Команда 2 · Стереометры</strong><code>DEMO-TEAM-02 · условное приглашение</code></div><span class="status-chip info">Ссылка 2</span></div></div>`;
  switch (stage.screen) {
    case 'home': {
      const content = `<section class="demo-home-hero"><div><span class="eyebrow">SEA PIRATES · GEOMETRY EXPEDITION</span><h2>Морской<br><em>бой.</em></h2><p>Собери экипаж. Выведи флот в открытое море. Докажи каждый выстрел геометрией.</p><div class="demo-home-stats"><span><b>02</b> экипажа</span><span><b>79</b> вопросов</span><span><b>10×10</b> карта</span></div></div><img src="./assets/sea-pirates/hero/hero-seascape.svg" alt="Галеон Sea Pirates"></section><div class="home-grid demo-home-grid"><section class="panel"><span class="eyebrow">Образовательная игра</span><h2 class="page-heading">Два флота.<br>Одна цель.</h2><p class="page-subtitle">Онлайн-игра по теме «Четырёхугольники» для 8 класса. Две команды, два флота и вопросы на знание геометрии.</p><div class="info-list"><div class="info-item"><span class="info-icon">2</span><span><strong>Две команды</strong><br>Каждая играет со своего устройства.</span></div><div class="info-item"><span class="info-icon">79</span><span><strong>Учебных карточек</strong><br>Вопросы появляются при попадании.</span></div><div class="info-item"><span class="info-icon">1</span><span><strong>Отдельный ведущий</strong><br>Учитель проверяет ответы и управляет партией.</span></div></div></section><div class="stack"><section class="panel"><span class="eyebrow">Для учителя</span><h3 class="section-title">Создать игровую комнату</h3><div class="field"><label>Название команды 1</label><input value="Геометры" disabled></div><div class="field" style="margin-top:10px"><label>Название команды 2</label><input value="Стереометры" disabled></div><button class="button button-full" style="margin-top:12px" disabled>Создать комнату</button></section><section class="panel"><span class="eyebrow">Для команды</span><h3 class="section-title">Подключиться к игре</h3><div class="field"><label>Персональная ссылка или токен приглашения</label><input placeholder="Вставьте приглашение" disabled></div><button class="button button-secondary button-full" style="margin-top:10px" disabled>Подключиться</button></section></div></div>`;
      return demoScreenFrame({ role: 'Общий экран · выбор роли', status: 'Стартовая страница', title: 'Главный экран приложения', subtitle: 'Два понятных сценария входа: учитель создаёт комнату, участники подключаются к ней.', content });
    }
    case 'room': {
      const content = `<div class="team-grid">${demoTeamCard(1, 'Геометры', false)}${demoTeamCard(2, 'Стереометры', false)}</div><section class="card" style="margin-top:14px"><div class="top-actions"><div><span class="eyebrow">Комната создана</span><h3 class="section-title">Комната MB-7K4Q2N</h3><p class="small-note">Ведущий подключён · ожидаем команды</p></div><span class="status-chip success">Создана</span></div><h3 class="section-title">Персональные приглашения</h3>${inviteRows}<p class="small-note" style="margin-top:10px">Условные демонстрационные коды. Они не являются действительными ссылками.</p></section>`;
      return demoScreenFrame({ role: 'Ведущий · панель комнаты', status: 'Ожидание команд', title: 'Комната создана', subtitle: 'Пример экрана, который учитель видит сразу после создания комнаты.', content });
    }
    case 'join': {
      const content = `<section class="panel narrow"><div class="top-actions"><div><span class="eyebrow">Игровая комната MB-7K4Q2N</span><h3 class="section-title">Геометры</h3></div><span class="status-chip success">Команда подключена</span></div><p class="page-subtitle">Ожидаем подключения второй команды. После этого откроется этап расстановки кораблей.</p><div class="team-grid">${demoTeamCard(1, 'Геометры', false)}${demoTeamCard(2, 'Стереометры', false)}</div></section><div class="notice" style="margin-top:14px"><strong>Подключение завершено.</strong> Каждая команда работает в отдельной браузерной сессии, но видит общее состояние комнаты.</div>`;
      return demoScreenFrame({ role: 'Команда 1 · экран участника', status: 'Ожидание соперника', title: 'Команда подключилась', subtitle: 'Экран участника после перехода по своему персональному приглашению.', content });
    }
    case 'placement': {
      const counts = `<div class="team-meta"><span>4-клеточные</span><strong>1 / 1</strong></div><div class="team-meta"><span>3-клеточные</span><strong>2 / 2</strong></div><div class="team-meta"><span>2-клеточные</span><strong>3 / 3</strong></div><div class="team-meta"><span>1-клеточные</span><strong>4 / 4</strong></div>`;
      const content = `<div class="demo-ship-picks">${[4,3,2,1].map((length)=>`<div class="demo-ship-pick"><img src="./assets/sea-pirates/ships/ship-${length}-classic.svg" alt=""><b>${length} ${length===1?'клетка':'клетки'}</b><small>${length===4?'1':length===3?'2':length===2?'3':'4'} в составе</small></div>`).join('')}</div><div class="board-layout"><section class="card"><div class="placement-controls"><div class="field"><label>Тип корабля</label><select disabled><option>4 клетки</option></select></div><div class="field"><label>Направление</label><select disabled><option>Горизонтально</option></select></div></div>${demoBoardHTML({ title: 'Ваше поле 10 × 10', mode: 'placement', ships: ownFleet })}<div class="ship-list"><span class="ship-tag">4-клеточный · горизонтально</span><span class="ship-tag">3-клеточный · вертикально</span><span class="ship-tag">3-клеточный · горизонтально</span><span class="ship-tag">Ещё 7 кораблей</span></div><div class="notice">Расстановка сохранена и прошла проверку: корабли не выходят за границы и не соприкасаются.</div></section><section class="card"><span class="eyebrow">Состав флота</span><h3 class="section-title">10 кораблей · 20 клеток</h3>${counts}<div class="divider"></div><div class="team-meta"><span>Всего клеток</span><strong>20 / 20</strong></div><div class="progress-track" style="margin:10px 0 16px"><span style="width:100%"></span></div><div class="notice success"><strong>Расстановка сохранена.</strong><br>Команда может подтвердить готовность.</div><button class="button button-success button-full" style="margin-top:12px" disabled>Готовность подтверждена</button></section></div>`;
      return demoScreenFrame({ role: 'Команда 1 · подготовка', status: 'Флот готов', title: 'Расстановка флота', subtitle: 'Пример экрана перед подтверждением готовности команды.', content });
    }
    case 'ready': {
      const content = `<div class="team-grid">${demoTeamCard(1, 'Геометры', true)}${demoTeamCard(2, 'Стереометры', true)}</div><section class="card" style="margin-top:14px"><span class="eyebrow">Подготовка завершена</span><h3 class="section-title">Обе команды расставили корабли</h3><p class="page-subtitle">Можно запускать сражение. Первая команда будет выбрана автоматически.</p><div class="notice success"><strong>Готовность подтверждена обеими командами.</strong></div><button class="button button-success" style="margin-top:12px" disabled>Начать игру</button></section>`;
      return demoScreenFrame({ role: 'Ведущий · перед стартом', status: 'Готовы к старту', title: 'Все участники готовы', subtitle: 'Экран ведущего, когда обе команды завершили подготовку.', content });
    }
    case 'turn': {
      const selectedLabel = coordinateLabel(demoSelectedCell.rowNo, demoSelectedCell.colNo);
      const content = `<div class="score-strip"><div class="score-box"><strong>3</strong><span>Ваши баллы</span></div><div class="score-box"><strong>1</strong><span>Ваши корабли уничтожены</span></div><div class="score-box"><strong>ХОД</strong><span>Геометры</span></div></div><div class="notice success"><strong>Ваш ход.</strong> Выберите свободную координату на поле соперника.</div><div class="board-layout" style="margin-top:14px">${demoBoardHTML({ title: 'Ваше поле', mode: 'own', ships: ownFleet, markers: ownMarkers })}${demoBoardHTML({ title: 'Поле соперника · выберите клетку', mode: 'target', markers: targetMarkers, selected: demoSelectedCell, clickable: true })}</div><section class="card selected-coordinate" style="margin-top:14px"><div class="top-actions"><div><span class="eyebrow">Выбрана координата атаки</span><h3 class="page-heading">${esc(selectedLabel)}</h3><p class="small-note">${esc(coordinateDescription(demoSelectedCell.rowNo, demoSelectedCell.colNo))}</p></div><span class="status-chip info">Демо-выбор</span></div><button class="button button-success" disabled>Подтвердить выстрел · действие отключено в демо</button></section>`;
      return demoScreenFrame({ role: 'Команда 1 · активный ход', status: 'Ваш ход', title: 'Игровое поле команды', subtitle: 'На экране одновременно отображаются собственный флот и поле для выбора атаки.', content });
    }
    case 'question': {
      const content = `<div class="demo-privacy-grid"><section class="panel"><div class="top-actions"><div><span class="eyebrow">Экран атакующей команды</span><h3 class="section-title">Геометры</h3></div><span class="status-chip warning">Ожидается проверка</span></div><div class="question-card"><div class="top-actions"><span class="eyebrow">Попадание · В4</span><span class="status-chip info">Вопрос № 24</span></div><div class="question-text">Какими свойствами обладают диагонали прямоугольника?</div><div class="notice">Обсудите ответ и сообщите его учителю. Балл и попадание будут зафиксированы после проверки ведущим.</div></div></section><section class="panel"><div class="top-actions"><div><span class="eyebrow">Экран команды-соперника</span><h3 class="section-title">Стереометры</h3></div><span class="status-chip info">Ожидание</span></div><div class="empty-state"><strong>Соперник отвечает на вопрос</strong>Ожидайте решения ведущего. Содержание вопроса и координата попадания вам не показываются.</div><div class="demo-private-mask"><span class="lock-dot">●</span> Вопрос скрыт от соперника</div></section></div>`;
      return demoScreenFrame({ role: 'Два командных экрана · один момент времени', status: 'Ожидается ответ', title: 'Вопрос после попадания', subtitle: 'Сравнение ролевых экранов на одном этапе партии: атакующая команда и соперник.', content });
    }
    case 'review': {
      const verdictLabel = { correct: 'Верно · +1 балл', incorrect: 'Неверно', no_answer: 'Ответ не дан' }[demoVerdict];
      const content = `<section class="card"><div class="top-actions"><div><span class="eyebrow">Требуется проверка</span><h3 class="section-title">Вопрос № 24</h3></div><span class="status-chip warning">Ожидает решения</span></div><p class="small-note">Отвечает: <strong>Геометры</strong> · Координата: <strong>В4</strong></p><div class="question-card"><div class="question-text">Какими свойствами обладают диагонали прямоугольника?</div><div class="answer-key"><strong>Эталонный ответ</strong>Диагонали прямоугольника равны и точкой пересечения делятся пополам.<p>Это свойство относится к любому прямоугольнику, в том числе к квадрату.</p></div></div><p class="small-note">Выслушайте устный ответ команды и выберите результат проверки.</p><div class="button-row demo-verdict-row"><button class="button button-success ${demoVerdict === 'correct' ? 'demo-choice-active' : ''}" data-action="demo-verdict" data-verdict="correct">Ответ верный · +1 балл</button><button class="button button-danger ${demoVerdict === 'incorrect' ? 'demo-choice-active' : ''}" data-action="demo-verdict" data-verdict="incorrect">Ответ неверный</button><button class="button button-secondary ${demoVerdict === 'no_answer' ? 'demo-choice-active' : ''}" data-action="demo-verdict" data-verdict="no_answer">Ответ не дан</button></div><div class="demo-selected-verdict">В демонстрации выбран вариант: <strong>${esc(verdictLabel)}</strong>. Нажатие не отправляет решение в настоящую партию.</div></section>`;
      return demoScreenFrame({ role: 'Ведущий · окно проверки', status: 'Открыт эталонный ответ', title: 'Панель проверки ответа', subtitle: 'Учитель видит больше информации, чем любая из команд: вопрос, ключ и пояснение.', content });
    }
    case 'result': {
      const options = [
        { key: 'correct', title: 'Ответ верный', state: 'Попадание подтверждено', score: '+1 балл', next: 'Команда продолжает ход', mark: '×', tone: 'success' },
        { key: 'incorrect', title: 'Ответ неверный', state: 'Попадание не засчитано', score: '0 баллов', next: 'Ход переходит сопернику', mark: '—', tone: 'danger' },
        { key: 'no_answer', title: 'Ответ не дан', state: 'Попадание не засчитано', score: '0 баллов', next: 'Ход переходит сопернику', mark: '—', tone: 'neutral' }
      ];
      const selected = options.find((item) => item.key === demoVerdict) || options[0];
      const cards = options.map((item) => `<button type="button" class="demo-outcome-card ${item.tone} ${demoVerdict === item.key ? 'active' : ''}" data-action="demo-verdict" data-verdict="${item.key}"><span class="demo-outcome-kicker">${item.title}</span><strong>${item.state}</strong><b>${item.score}</b><small>${item.next}</small></button>`).join('');
      const content = `<div class="demo-outcomes">${cards}</div><section class="card demo-outcome-detail"><div><span class="eyebrow">Выбранный сценарий</span><h3 class="section-title">${selected.title}</h3></div><div class="demo-result-line"><span class="demo-result-symbol ${selected.tone}">${selected.mark}</span><div><strong>${selected.state}</strong><small>${selected.next}</small></div><b>${selected.score}</b></div><div class="notice ${selected.key === 'correct' ? 'success' : 'warning'}">${selected.key === 'correct' ? 'Клетка отмечается как подтверждённое попадание. Балл начисляется, корабль получает повреждение.' : 'Клетка не отмечается как попадание. Корабль остаётся целым, балл не начисляется, а координата может быть выбрана повторно в дальнейшем.'}</div></section>`;
      return demoScreenFrame({ role: 'Результат для участников · обновлённые поля', status: 'Сценарии ответа', title: 'Как меняется игра после проверки', subtitle: 'Нажми любой вариант: демонстрация переключит результат и покажет, что увидят участники.', content });
    }
    case 'teacher': {
      const content = `<div class="team-grid">${demoTeamCard(1, 'Геометры', true, 3, 1)}${demoTeamCard(2, 'Стереометры', true, 2, 2)}</div><div class="divider"></div><section class="card"><div class="top-actions"><div><span class="eyebrow">Состояние партии</span><h3 class="section-title">${demoPaused ? 'Игра приостановлена' : 'Игра идёт'}</h3></div><span class="status-chip ${demoPaused ? 'warning' : 'success'}">${demoPaused ? 'Пауза' : 'Активная партия'}</span></div><div class="button-row"><button class="button ${demoPaused ? 'button-success' : 'button-secondary'}" data-action="demo-pause">${demoPaused ? 'Продолжить игру' : 'Пауза'}</button><button class="button button-secondary" disabled>Отменить последнее решение</button><button class="button button-danger" disabled>Завершить досрочно</button></div><p class="small-note" style="margin-top:10px">Элементы управления здесь не меняют состояние настоящей комнаты.</p></section><section class="card" style="margin-top:14px"><div class="top-actions"><h3 class="section-title">Журнал игры</h3><span class="small-note">4 события</span></div><div class="event-list"><div class="event-row"><span class="event-time">12:04</span><span class="event-text">Геометры · В4 · вопрос № 24</span><span class="event-result">Попадание подтверждено</span></div><div class="event-row"><span class="event-time">12:02</span><span class="event-text">Стереометры · А7</span><span class="event-result">Промах</span></div><div class="event-row"><span class="event-time">11:59</span><span class="event-text">Геометры · Б2 · вопрос № 11</span><span class="event-result">Ответ неверный</span></div></div></section>`;
      return demoScreenFrame({ role: 'Ведущий · управление', status: 'Инструменты учителя', title: 'Панель управления и журнал', subtitle: 'Сводный экран для управления партией и отслеживания действий команд.', content });
    }
    case 'summary': {
      const content = `<section class="card"><div class="top-actions"><div><span class="eyebrow">Партия завершена</span><h3 class="page-heading">Победили «Геометры»</h3><p class="page-subtitle">Флот соперника полностью уничтожен.</p></div><span class="status-chip success">Победа</span></div><div class="team-grid"><div class="team-card"><h3>Геометры</h3><div class="mini-stat-grid"><div class="mini-stat"><strong>8</strong><span>Баллы</span></div><div class="mini-stat"><strong>8</strong><span>Верно</span></div><div class="mini-stat"><strong>2</strong><span>Неверно</span></div><div class="mini-stat"><strong>80%</strong><span>Точность</span></div></div><p class="small-note">Промахи: 4 · Без ответа: 0</p></div><div class="team-card"><h3>Стереометры</h3><div class="mini-stat-grid"><div class="mini-stat"><strong>6</strong><span>Баллы</span></div><div class="mini-stat"><strong>6</strong><span>Верно</span></div><div class="mini-stat"><strong>3</strong><span>Неверно</span></div><div class="mini-stat"><strong>67%</strong><span>Точность</span></div></div><p class="small-note">Промахи: 5 · Без ответа: 1</p></div></div></section><div class="notice" style="margin-top:14px"><strong>Принцип подведения итогов.</strong> Победа определяется уничтожением флота соперника. Баллы отдельно отражают правильные математические ответы.</div>`;
      return demoScreenFrame({ role: 'Ведущий · итоги партии', status: 'Финальный экран', title: 'Статистика и результат', subtitle: 'Пример экрана завершённой партии. Все показатели условные и нужны только для показа.', content });
    }
    case 'architecture': {
      const content = `<section class="card"><div class="demo-architecture-large"><div class="demo-architecture-clients"><div><b>Ведущий</b><small>Панель учителя</small></div><div><b>Команда 1</b><small>Игровое поле</small></div><div><b>Команда 2</b><small>Игровое поле</small></div></div><div class="demo-architecture-connector">HTTPS · JWT · запросы от клиента</div><div class="demo-architecture-server"><b>Supabase Edge Function · game-api</b><small>Проверяет сессию, роль и допустимость действия</small></div><div class="demo-architecture-connector">Серверные RPC · атомарное изменение данных · Private Realtime</div><div class="demo-architecture-db"><b>PostgreSQL</b><small>Комнаты · команды · флот · выстрелы · события · 79 вопросов</small></div></div><div class="demo-security-row"><span class="status-chip success">RLS и ролевой доступ</span><span class="status-chip success">Приватные каналы</span><span class="status-chip info">Секретные ключи только на сервере</span></div></section>`;
      return demoScreenFrame({ role: 'Техническая архитектура', status: 'Клиент + Backend + БД', title: 'Как устроена платформа', subtitle: 'Схема сетевого взаимодействия и серверной проверки игровых команд.', content });
    }
    case 'development': {
      const content = `<section class="card"><div class="demo-roadmap"><div class="demo-roadmap-step"><i>01</i><div><b>Методическая проработка</b><small>Цели, роли, бумажные правила и спорные игровые ситуации</small></div><span>Основа</span></div><div class="demo-roadmap-step"><i>02</i><div><b>Учебное содержание</b><small>Редактура, нумерация, ответы и пояснения к 79 карточкам</small></div><span>Контент</span></div><div class="demo-roadmap-step"><i>03</i><div><b>Проектирование продукта</b><small>Сценарии пользователей, экраны, состояние игры и разграничение данных</small></div><span>UX / логика</span></div><div class="demo-roadmap-step"><i>04</i><div><b>Реализация</b><small>Frontend, игровое ядро, PostgreSQL, RPC, Edge Function и Realtime</small></div><span>Разработка</span></div><div class="demo-roadmap-step"><i>05</i><div><b>Тестирование</b><small>Создание комнаты, приглашения, три роли, игровые ходы и проверка ответов</small></div><span>Проверка</span></div></div><div class="demo-final-stats"><span><b>79</b> вопросов</span><span><b>3</b> роли</span><span><b>10 × 10</b> поле</span><span><b>25/25</b> тестов ядра</span></div></section><section class="demo-artifact-card"><div><span class="eyebrow">Визуальный обзор проекта</span><h3 class="section-title">Инфографика разработки</h3><p class="small-note">Один лист: назначение игры, механика, интерфейсы, технологии и результат.</p></div><div class="demo-artifact-actions"><a class="button button-secondary" href="./assets/morskoy_boy_project_overview.png" target="_blank" rel="noopener">Открыть PNG ↗</a><a class="button button-ghost" href="./assets/morskoy_boy_project_overview.svg" target="_blank" rel="noopener">Исходник SVG ↗</a></div></section><img class="demo-project-poster" src="./assets/morskoy_boy_project_overview.png" alt="Инфографика проекта Морской бой" loading="lazy">`;
      return demoScreenFrame({ role: 'История проекта', status: 'Путь разработки', title: 'От учебной игры к сетевой платформе', subtitle: 'Последовательность решений и готовые результаты каждого этапа.', content });
    }
    default:
      return demoScreenFrame({ role: 'Демо проекта', status: 'Раздел', title: stage.title, subtitle: stage.summary, content: '<section class="card">Экран подготовлен для демонстрации.</section>' });
  }
}

function renderDemo() {
  const stage = DEMO_STAGES[Math.min(Math.max(demoStage, 0), DEMO_STAGES.length - 1)];
  const progress = Math.round(((demoStage + 1) / DEMO_STAGES.length) * 100);
  const categoryNav = DEMO_CATEGORIES.map((category, categoryIndex) => {
    const buttons = category.stages.map((item) => {
      const index = DEMO_STAGES.findIndex((entry) => entry.id === item.id);
      return `<button type="button" class="demo-nav-step ${index === demoStage ? 'active' : ''}" data-action="demo-stage" data-stage="${index}" aria-current="${index === demoStage ? 'step' : 'false'}"><span>${String(index + 1).padStart(2, '0')}</span>${esc(item.nav)}</button>`;
    }).join('');
    const active = category.stages.some((item) => DEMO_STAGES[demoStage]?.id === item.id);
    return `<section class="demo-nav-group ${active ? 'active' : ''}"><div class="demo-nav-group-title"><span>${String(categoryIndex + 1).padStart(2, '0')}</span><b>${esc(category.label)}</b></div><p>${esc(category.caption)}</p>${buttons}</section>`;
  }).join('');
  const notes = stage.focus.map((item) => `<li>${esc(item)}</li>`).join('');
  const previousDisabled = demoStage === 0 ? 'disabled' : '';
  const nextLabel = demoStage === DEMO_STAGES.length - 1 ? 'К началу маршрута' : 'Следующий экран';
  return `<div class="demo-v2-page">
    <section class="demo-v2-heading"><div><span class="eyebrow">Отдельный демонстрационный режим · без входа и без записи данных</span><h1>Показ платформы</h1><p>Последовательный просмотр реальных пользовательских сценариев: от входа в комнату до итогов партии и устройства системы.</p></div><div class="demo-v2-heading-meta"><span class="demo-v2-count">${DEMO_STAGES.length} экранов</span><span class="demo-v2-safe"><i></i> Без подключения к игровой комнате</span></div></section>
    <div class="demo-v2-progress"><div class="demo-v2-progress-label"><span>Маршрут демонстрации</span><b>Экран ${demoStage + 1} из ${DEMO_STAGES.length}</b></div><div class="demo-v2-progress-track"><i style="width:${progress}%"></i></div></div>
    <div class="demo-v2-layout"><aside class="demo-v2-sidebar"><div class="demo-v2-sidebar-head"><span class="eyebrow">Сценарий показа</span><b>Этапы и категории</b></div>${categoryNav}</aside>
      <main class="demo-v2-main"><header class="demo-v2-stage-head"><div><div class="demo-v2-breadcrumb">${esc(stage.categoryLabel)} <span>/</span> ${String(demoStage + 1).padStart(2, '0')}</div><h2>${esc(stage.title)}</h2><p>${esc(stage.summary)}</p></div><span class="status-chip info">${esc(stage.status)}</span></header>
        <section class="demo-v2-viewer"><div class="demo-v2-viewer-caption"><span><i></i> ЭКРАН ПЛАТФОРМЫ</span><span>${esc(stage.role)}</span></div>${renderDemoScreen(stage)}</section>
        <section class="demo-v2-notes"><div><span class="eyebrow">На что обратить внимание</span><ul>${notes}</ul></div><div class="demo-v2-interaction"><b><span class="demo-hint-mark">↳</span> Как показать</b><p>${esc(stage.interaction)}</p></div></section>
        <footer class="demo-v2-footer"><button class="button button-secondary" data-action="demo-prev" ${previousDisabled}>← Предыдущий экран</button><span>${String(demoStage + 1).padStart(2, '0')} / ${String(DEMO_STAGES.length).padStart(2, '0')}</span><button class="button" data-action="demo-next">${nextLabel} →</button></footer>
      </main>
    </div>
  </div>`;
}

function generateRandomFleetLayout() {
  const next = [];
  for (const length of FLEET_LENGTHS) {
    let placed = false;
    for (let attempt = 0; attempt < 2400 && !placed; attempt += 1) {
      const orientation = Math.random() < 0.5 ? 'horizontal' : 'vertical';
      const ship = { id: `ship-${next.length + 1}`, length, orientation, startRow: 1 + Math.floor(Math.random() * 10), startCol: 1 + Math.floor(Math.random() * 10) };
      if (canPlaceShip(ship, next)) { next.push(ship); placed = true; }
    }
    if (!placed) return null;
  }
  return validateFleetPlacement(next).valid ? next : null;
}

function renderAiProfileSetup() {
  const profile = aiGame.profile;
  const colors = [['tide','Морская волна'],['coral','Коралл'],['gold','Латунь'],['violet','Шторм'],['pine','Изумруд']];
  const emblems = Object.keys(CREW_EMBLEMS).map((emblem) => `<button type="button" class="emblem-choice ${profile.branding.emblem === emblem ? 'is-selected' : ''}" data-action="ai-profile-emblem" data-emblem="${emblem}" aria-pressed="${profile.branding.emblem === emblem}"><img src="${emblemUrl(emblem)}" alt=""><span>${CREW_EMBLEM_LABELS[emblem]}</span></button>`).join('');
  const swatches = colors.map(([color,label]) => `<button type="button" class="color-swatch color-swatch--${color} ${profile.branding.color === color ? 'is-selected' : ''}" data-action="ai-profile-color" data-color="${color}" aria-label="${label}" aria-pressed="${profile.branding.color === color}"><i></i></button>`).join('');
  const avatars = Object.keys(SOLO_AVATARS).map((avatar) => `<button type="button" class="solo-avatar-choice ${profile.avatar === avatar ? 'is-selected' : ''}" data-action="ai-profile-avatar" data-avatar="${avatar}" aria-pressed="${profile.avatar === avatar}"><span>${SOLO_AVATARS[avatar]}</span><small>${SOLO_AVATAR_LABELS[avatar]}</small></button>`).join('');
  return `<div class="ai-prep-page ai-profile-page">
    <div class="ai-prep-steps"><span class="is-current"><b>01</b> Экипаж</span><i></i><span><b>02</b> Расстановка флота</span><i></i><span><b>03</b> Сражение</span></div>
    <header class="ai-prep-heading"><span class="eyebrow">ОДИНОЧНАЯ ЭКСПЕДИЦИЯ</span><h1>Соберите свой экипаж</h1><p>Выберите имя команды, эмблему и цвет флота. Представьтесь капитаном — и можно выходить в море.</p></header>
    <div class="ai-profile-layout">
      <section class="card ai-profile-card">
        <div class="ai-profile-preview" style="--crew-accent:${CREW_COLORS[profile.branding.color]}">
          ${soloCrestMarkup(profile.branding,'large')}
          <div><span>ВАШ ЭКИПАЖ</span><strong class="ai-profile-preview-team">${esc(profile.teamName)}</strong><small>Игрок: <b class="ai-profile-preview-player">${esc(profile.playerName)}</b></small></div>
          ${soloPlayerBadge(profile,'large')}
        </div>
        <div class="ai-profile-fields">
          <label class="field"><span>Название команды</span><input id="aiTeamName" maxlength="40" value="${esc(profile.teamName)}" autocomplete="off" placeholder="Например, Морские волки"></label>
          <label class="field"><span>Имя игрока</span><input id="aiCaptainName" maxlength="32" value="${esc(profile.playerName)}" autocomplete="off" placeholder="Как к вам обращаться в игре"></label>
        </div>
        <div class="ai-profile-choice-block"><div class="choice-label">Эмблема команды</div><div class="emblem-picker ai-profile-emblems">${emblems}</div></div>
        <div class="ai-profile-choice-block"><div class="choice-label">Цвет флота</div><div class="color-picker">${swatches}</div></div>
        <div class="ai-profile-choice-block"><div class="choice-label">Ваш знак капитана</div><div class="solo-avatar-picker">${avatars}</div></div>
        <div class="ai-profile-actions"><button class="button button-primary" type="button" data-action="ai-go-placement">Далее: расставить корабли <span>↗</span></button></div>
      </section>
      <aside class="ai-profile-aside"><div class="ai-profile-opponent-art"><img src="./assets/sea-pirates/ships/ship-4-classic.svg" alt=""></div><span class="eyebrow">ВАШ СОПЕРНИК</span><h2>Капитан Байт</h2><p>Компьютер уже подготовил свой флот. Его корабли останутся скрытыми до попаданий.</p><div class="ai-profile-aside-note"><span>✦</span><div><b>Автономная партия</b><small>Без регистрации, комнаты и подключения к серверу.</small></div></div></aside>
    </div>
  </div>`;
}

function aiPlacementCounts(ships) {
  const counts = { 4: 0, 3: 0, 2: 0, 1: 0 };
  for (const ship of ships) counts[ship.length] = (counts[ship.length] || 0) + 1;
  return counts;
}
function addAiPlacementShip(rowNo, colNo) {
  if (!aiMode || !aiGame || aiGame.stage !== 'placement') return;
  const ships = aiGame.placementShips;
  const length = aiGame.selectedShipLength;
  const counts = aiPlacementCounts(ships);
  if (counts[length] >= EXPECTED_COUNTS[length]) return toast('Корабли этого размера уже размещены.', 'error');
  const ship = { id: `solo-ship-${ships.length + 1}`, length, orientation: aiGame.selectedOrientation, startRow: rowNo, startCol: colNo };
  if (!canPlaceShip(ship, ships)) return toast('Корабль выходит за границы поля или касается другого судна.', 'error');
  ships.push(ship);
  const nextLength = [4,3,2,1].find((item) => aiPlacementCounts(ships)[item] < EXPECTED_COUNTS[item]);
  if (nextLength) aiGame.selectedShipLength = nextLength;
  render();
}
function renderAiPlacement() {
  const ships = aiGame.placementShips;
  const counts = aiPlacementCounts(ships);
  const usedCells = ships.reduce((sum, ship) => sum + ship.length, 0);
  const validation = validateFleetPlacement(ships);
  const complete = ships.length === FLEET_LENGTHS.length && validation.valid;
  const shipChoices = [4,3,2,1].map((length) => {
    const remaining = EXPECTED_COUNTS[length] - counts[length];
    return `<button type="button" class="ai-placement-ship ${aiGame.selectedShipLength === length ? 'is-selected' : ''} ${remaining === 0 ? 'is-complete' : ''}" data-action="ai-placement-size" data-length="${length}" ${remaining === 0 ? 'disabled' : ''}><img src="./assets/sea-pirates/ships/ship-${length}-classic.svg" alt=""><span><b>${length} ${length === 1 ? 'клетка' : 'клетки'}</b><small>${remaining ? `Осталось: ${remaining}` : 'Готово'}</small></span><strong>${counts[length]}/${EXPECTED_COUNTS[length]}</strong></button>`;
  }).join('');
  const board = boardHTML({ title: 'Ваш флот', mode: 'placement', ships, disabled: false });
  const remainingShips = FLEET_LENGTHS.length - ships.length;
  return `<div class="ai-prep-page ai-placement-page">
    <div class="ai-prep-steps"><span class="is-done"><b>01</b> Экипаж</span><i></i><span class="is-current"><b>02</b> Расстановка флота</span><i></i><span><b>03</b> Сражение</span></div>
    <header class="ai-prep-heading ai-placement-heading"><div><span class="eyebrow">ВЕРФЬ · ПОДГОТОВКА К ПАРТИИ</span><h1>Разместите свои корабли</h1><p>Выберите корабль и направление, затем нажмите на клетку поля. Корабли не должны соприкасаться, даже по диагонали.</p></div><div class="ai-placement-total"><strong>${ships.length}<small>/10</small></strong><span>кораблей готово</span><b>${usedCells}/20 клеток</b></div></header>
    <div class="ai-placement-layout">
      <section class="ai-placement-board-panel">${board}</section>
      <aside class="ai-placement-controls card">
        <div class="ai-placement-controls-head"><span class="eyebrow">ВАШ ФЛОТ</span><h2>Выберите корабль</h2></div>
        <div class="ai-placement-ship-list">${shipChoices}</div>
        <div class="ai-placement-orientation"><span class="choice-label">Направление</span><div><button type="button" class="button button-small ${aiGame.selectedOrientation === 'horizontal' ? 'is-active' : 'button-secondary'}" data-action="ai-placement-orientation" data-orientation="horizontal">Горизонтально</button><button type="button" class="button button-small ${aiGame.selectedOrientation === 'vertical' ? 'is-active' : 'button-secondary'}" data-action="ai-placement-orientation" data-orientation="vertical">Вертикально</button></div></div>
        <div class="ai-placement-tools"><button type="button" class="button button-secondary" data-action="ai-placement-undo" ${ships.length ? '' : 'disabled'}>Отменить последний</button><button type="button" class="button button-secondary" data-action="ai-placement-random">Случайно</button><button type="button" class="button button-ghost" data-action="ai-placement-clear" ${ships.length ? '' : 'disabled'}>Очистить</button></div>
        <div class="ai-placement-opponent"><img src="./assets/sea-pirates/ships/ship-4-classic.svg" alt=""><div><b>Флот капитана Байта готов</b><small>10 кораблей · расположение скрыто</small></div><span>✓</span></div>
        <button type="button" class="button button-primary ai-placement-start" data-action="ai-placement-start" ${complete ? '' : 'disabled'}>Начать сражение <span>↗</span></button>
        <button type="button" class="ai-back-link" data-action="ai-back-profile">← Вернуться к настройке экипажа</button>
        ${remainingShips ? `<p class="ai-placement-hint">Разместите ещё ${remainingShips} ${remainingShips === 1 ? 'корабль' : 'кораблей'}, чтобы начать игру.</p>` : '<p class="ai-placement-hint is-ready">Флот готов к выходу в море.</p>'}
      </aside>
    </div>
  </div>`;
}

function beginAiBattle() {
  const validation = validateFleetPlacement(aiGame.placementShips);
  if (!validation.valid) return toast(validation.errors.map((item) => item.message).join(' '), 'error');
  if (aiGame.placementShips.length !== FLEET_LENGTHS.length) return toast('Сначала разместите все 10 кораблей.', 'error');
  aiGame.playerFleet = aiGame.placementShips.map((ship) => ({ ...ship }));
  aiGame.stage = 'battle';
  aiGame.phase = 'active';
  aiGame.turn = 'player';
  aiGame.notice = { type: 'info', title: 'Ваш ход', text: 'Выберите координату на поле капитана Байта.' };
  aiLog(`Экипаж «${aiGame.profile.teamName}» готов. Капитан ${aiGame.profile.playerName} начинает партию.`);
  render();
}

function startAiGame() {
  stopRealtime();
  const computerFleet = generateRandomFleetLayout();
  if (!computerFleet) return toast('Не удалось подготовить флот соперника. Попробуйте ещё раз.', 'error');
  const profile = loadSoloProfile();
  aiGame = {
    profile,
    playerName: profile.teamName,
    captainName: profile.playerName,
    playerAvatar: profile.avatar,
    computerName: 'Капитан Байт',
    playerFleet: [], computerFleet, placementShips: [],
    selectedShipLength: 4, selectedOrientation: 'horizontal',
    playerShots: [], computerShots: [],
    playerScore: 0, computerScore: 0, turn: 'player', phase: 'setup', stage: 'profile',
    selectedShot: null, pendingQuestion: null, usedQuestions: [],
    log: [{ type: 'system', text: 'Капитан Байт подготовил свой флот. Настройте экипаж и разместите собственные корабли.' }],
    notice: { type: 'info', title: 'Подготовка к экспедиции', text: 'Сначала соберите экипаж и разместите флот на карте.' },
    feedback: null, busy: false, computerMoves: 0, computerOpeningAttackPending: true
  };
  aiMode = true;
  demoMode = false;
  persistSoloProfile(profile);
  setConnection(false, 'Офлайн · компьютер');
  render();
}

function leaveAiGame() {
  aiMode = false;
  aiGame = null;
  demoMode = false;
  setConnection(false, 'Не подключено');
  render();
}
function aiNextQuestion() {
  const available = AI_QUIZ_DECK.filter((question) => !aiGame.usedQuestions.includes(question.id));
  const pool = available.length ? available : AI_QUIZ_DECK;
  const question = pool[Math.floor(Math.random() * pool.length)];
  aiGame.usedQuestions.push(question.id);
  return question;
}
function aiShipAt(fleet, rowNo, colNo) {
  return fleet.find((ship) => {
    const cells = Array.from({ length: ship.length }, (_, index) => ({
      rowNo: ship.startRow + (ship.orientation === 'vertical' ? index : 0),
      colNo: ship.startCol + (ship.orientation === 'horizontal' ? index : 0)
    }));
    return cells.some((cell) => cell.rowNo === rowNo && cell.colNo === colNo);
  }) || null;
}
function aiHitCount(shots) { return shots.filter((shot) => shot.result === 'confirmed_hit').length; }
function aiFleetDestroyed(fleet, shots) {
  const hits = new Set(shots.filter((shot) => shot.result === 'confirmed_hit').map((shot) => `${shot.rowNo}:${shot.colNo}`));
  return fleet.every((ship) => Array.from({ length: ship.length }, (_, index) => `${ship.startRow + (ship.orientation === 'vertical' ? index : 0)}:${ship.startCol + (ship.orientation === 'horizontal' ? index : 0)}`).every((key) => hits.has(key)));
}
function aiDestroyedShipCount(fleet, shots) {
  const hits = new Set(shots.filter((shot) => shot.result === 'confirmed_hit').map((shot) => `${shot.rowNo}:${shot.colNo}`));
  return fleet.filter((ship) => Array.from({ length: ship.length }, (_, index) => `${ship.startRow + (ship.orientation === 'vertical' ? index : 0)}:${ship.startCol + (ship.orientation === 'horizontal' ? index : 0)}`).every((key) => hits.has(key))).length;
}
function aiHasShot(shots, rowNo, colNo) {
  return shots.some((shot) => shot.rowNo === rowNo && shot.colNo === colNo && ['miss', 'confirmed_hit'].includes(shot.result));
}
function aiChooseComputerTarget() {
  const available = [];
  for (let rowNo = 1; rowNo <= 10; rowNo += 1) for (let colNo = 1; colNo <= 10; colNo += 1) {
    if (!aiHasShot(aiGame.computerShots, rowNo, colNo)) available.push({ rowNo, colNo });
  }
  if (!available.length) return null;

  // In the teacher-facing demo, the first computer response deliberately demonstrates
  // a confirmed hit. Later shots use a simple Battleship-style hunt around discovered hits.
  if (aiGame.computerOpeningAttackPending) {
    aiGame.computerOpeningAttackPending = false;
    const multiCellTargets = (aiGame.playerFleet || []).filter((ship) => ship.length > 1).flatMap((ship) =>
      Array.from({ length: ship.length }, (_, index) => ({
        rowNo: ship.startRow + (ship.orientation === 'vertical' ? index : 0),
        colNo: ship.startCol + (ship.orientation === 'horizontal' ? index : 0)
      }))
    ).filter((cell) => !aiHasShot(aiGame.computerShots, cell.rowNo, cell.colNo));
    const openingPool = multiCellTargets.length ? multiCellTargets : (aiGame.playerFleet || []).flatMap((ship) =>
      Array.from({ length: ship.length }, (_, index) => ({
        rowNo: ship.startRow + (ship.orientation === 'vertical' ? index : 0),
        colNo: ship.startCol + (ship.orientation === 'horizontal' ? index : 0)
      }))
    ).filter((cell) => !aiHasShot(aiGame.computerShots, cell.rowNo, cell.colNo));
    if (openingPool.length) return openingPool[Math.floor(Math.random() * openingPool.length)];
  }

  const latestHit = [...(aiGame.computerShots || [])].reverse().find((shot) => shot.result === 'confirmed_hit');
  if (latestHit) {
    const neighbours = [
      { rowNo: latestHit.rowNo - 1, colNo: latestHit.colNo },
      { rowNo: latestHit.rowNo + 1, colNo: latestHit.colNo },
      { rowNo: latestHit.rowNo, colNo: latestHit.colNo - 1 },
      { rowNo: latestHit.rowNo, colNo: latestHit.colNo + 1 }
    ].filter((cell) => cell.rowNo >= 1 && cell.rowNo <= 10 && cell.colNo >= 1 && cell.colNo <= 10
      && !aiHasShot(aiGame.computerShots, cell.rowNo, cell.colNo));
    if (neighbours.length) return neighbours[Math.floor(Math.random() * neighbours.length)];
  }

  return available[Math.floor(Math.random() * available.length)];
}
function aiLog(text) {
  aiGame.log.unshift({ type: 'event', text, time: new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) });
  aiGame.log = aiGame.log.slice(0, 16);
}
function fireAiPlayerShot() {
  if (!aiMode || !aiGame || aiGame.turn !== 'player' || aiGame.phase !== 'active' || aiGame.busy || aiGame.pendingQuestion || !aiGame.selectedShot) return;
  const { rowNo, colNo } = aiGame.selectedShot;
  aiGame.selectedShot = null;
  if (aiHasShot(aiGame.playerShots, rowNo, colNo)) return toast('Эта координата уже проверена.', 'error');
  const coordinate = coordinateLabel(rowNo, colNo);
  const ship = aiShipAt(aiGame.computerFleet, rowNo, colNo);
  if (!ship) {
    aiGame.playerShots.push({ rowNo, colNo, result: 'miss' });
    aiLog(`Ваш выстрел ${coordinate} — промах.`);
    aiGame.turn = 'computer';
    aiGame.notice = { type: 'warning', title: 'Промах!', text: `В секторе ${coordinate} нет корабля. Ход переходит компьютеру.` };
    render();
    window.setTimeout(() => runComputerTurn(), 650);
    return;
  }
  const question = aiNextQuestion();
  aiGame.pendingQuestion = { ...question, rowNo, colNo, coordinate };
  aiGame.notice = { type: 'warning', title: `Попадание · ${coordinate}`, text: 'Корабль обнаружен. Подтвердите попадание, ответив на вопрос по геометрии.' };
  aiLog(`Попадание в ${coordinate}. Открыт вопрос № ${question.number}.`);
  render();
}
function resolveAiAnswer(optionIndex) {
  const question = aiGame?.pendingQuestion;
  if (!question || aiGame.turn !== 'player') return;
  const correct = Number(optionIndex) === question.correctIndex;
  if (correct) {
    aiGame.playerShots.push({ rowNo: question.rowNo, colNo: question.colNo, result: 'confirmed_hit', questionId: question.id });
    aiGame.playerScore += 1;
    aiLog(`Вопрос № ${question.number}: верно. Попадание ${question.coordinate} подтверждено · +1 балл.`);
    const won = aiFleetDestroyed(aiGame.computerFleet, aiGame.playerShots);
    aiGame.pendingQuestion = null;
    aiGame.feedback = { correct: true, title: 'Верный ответ!', answer: question.answer, explanation: question.explanation };
    if (won) {
      aiGame.phase = 'finished'; aiGame.winner = 'player';
      aiGame.notice = { type: 'success', title: 'Победа!', text: 'Флот капитана Байта полностью уничтожен. Ты выиграла эту экспедицию.' };
      aiLog('Весь флот компьютера уничтожен. Победа игрока!');
    } else {
      aiGame.turn = 'player';
      aiGame.notice = { type: 'success', title: 'Попадание подтверждено · +1 балл', text: 'Верный ответ сохраняет за вами право следующего хода.' };
    }
    render();
  } else {
    aiGame.playerShots.push({ rowNo: question.rowNo, colNo: question.colNo, result: 'wrong_answer', questionId: question.id });
    aiLog(`Вопрос № ${question.number}: ответ неверный. Попадание ${question.coordinate} не засчитано.`);
    aiGame.pendingQuestion = null;
    aiGame.turn = 'computer';
    aiGame.feedback = { correct: false, title: 'Ответ не засчитан', answer: question.answer, explanation: question.explanation };
    aiGame.notice = { type: 'warning', title: 'Ход переходит компьютеру', text: `Координата ${question.coordinate} не повреждена. Её можно попробовать позже.` };
    render();
    window.setTimeout(() => runComputerTurn(), 700);
  }
}
async function runComputerTurn() {
  if (!aiMode || !aiGame || aiGame.phase !== 'active' || aiGame.turn !== 'computer' || aiGame.busy) return;
  aiGame.busy = true;
  aiGame.notice = { type: 'info', title: 'Ход капитана Байта', text: 'Компьютер изучает карту и выбирает координату…' };
  render();
  await new Promise((resolve) => window.setTimeout(resolve, 750));
  let safety = 0;
  while (aiMode && aiGame && aiGame.turn === 'computer' && aiGame.phase === 'active' && safety < 100) {
    safety += 1;
    const target = aiChooseComputerTarget();
    if (!target) { aiGame.phase = 'finished'; aiGame.winner = 'draw'; break; }
    const coordinate = coordinateLabel(target.rowNo, target.colNo);
    const ship = aiShipAt(aiGame.playerFleet, target.rowNo, target.colNo);
    if (ship) {
      const question = aiNextQuestion();
      // The computer has the keyed answer bank and passes its own check automatically.
      aiGame.computerShots.push({ ...target, result: 'confirmed_hit', questionId: question.id });
      aiGame.computerScore += 1;
      aiGame.computerMoves += 1;
      aiLog(`Компьютер попал в ${coordinate} и автоматически ответил на вопрос № ${question.number} верно.`);
      if (aiFleetDestroyed(aiGame.playerFleet, aiGame.computerShots)) {
        aiGame.phase = 'finished'; aiGame.winner = 'computer';
        aiGame.notice = { type: 'danger', title: 'Флот потерян', text: 'Капитан Байт уничтожил все ваши корабли. Можно начать новую партию.' };
        aiLog('Весь флот игрока уничтожен. Победа компьютера.');
        break;
      }
      aiGame.notice = { type: 'warning', title: `Компьютер попал · ${coordinate}`, text: 'Встроенный ключ подтвердил правильный ответ. По правилам верный ответ сохраняет ход — компьютер атакует снова.' };
      aiGame.turn = 'computer';
      render();
      await new Promise((resolve) => window.setTimeout(resolve, 680));
    } else {
      aiGame.computerShots.push({ ...target, result: 'miss' });
      aiLog(`Компьютер выстрелил в ${coordinate} — промах.`);
      aiGame.turn = 'player';
      aiGame.notice = { type: 'success', title: `Компьютер промахнулся · ${coordinate}`, text: 'Теперь ваш ход. Выберите сектор на карте соперника.' };
      break;
    }
  }
  if (aiGame) aiGame.busy = false;
  render();
}
function renderAiGame() {
  if (!aiGame) return '';
  if (aiGame.stage === 'profile') return renderAiProfileSetup();
  if (aiGame.stage === 'placement') return renderAiPlacement();

  const playerHits = aiHitCount(aiGame.playerShots);
  const computerHits = aiHitCount(aiGame.computerShots);
  const remainingComputer = 20 - playerHits;
  const remainingPlayer = 20 - computerHits;
  const active = aiGame.turn === 'player' && aiGame.phase === 'active' && !aiGame.busy && !aiGame.pendingQuestion;

  const ownBoard = boardHTML({ title: 'Ваш флот', mode: 'own', ships: aiGame.playerFleet, markers: aiGame.computerShots, disabled: true });
  const targetBoard = boardHTML({ title: `Флот «${aiGame.computerName}»`, mode: 'target', markers: aiGame.playerShots, disabled: !active, selected: aiGame.selectedShot });
  const noticeClass = aiGame.notice?.type === 'success' ? 'success' : aiGame.notice?.type === 'warning' ? 'warning' : aiGame.notice?.type === 'danger' ? 'danger' : 'info';
  const computerThinking = aiGame.turn === 'computer' && aiGame.phase === 'active';
  const noticeMark = (aiGame.busy || computerThinking) ? '<span class="mini-spinner" aria-hidden="true"></span>' : aiGame.notice?.type === 'success' ? '✓' : aiGame.notice?.type === 'warning' ? '!' : aiGame.notice?.type === 'danger' ? '×' : '⌖';
  const notice = `<section class="ai-turn-notice ai-turn-notice--${noticeClass} ${(aiGame.busy || computerThinking) ? 'is-busy' : ''}" role="status" aria-live="polite" aria-busy="${Boolean(aiGame.busy || computerThinking)}"><span class="ai-turn-mark">${noticeMark}</span><div><b>${esc(aiGame.notice?.title || 'Экспедиция')}</b><p>${esc(aiGame.notice?.text || '')}</p></div></section>`;

  let questionBlock = '';
  if (aiGame.pendingQuestion) {
    const question = aiGame.pendingQuestion;
    questionBlock = `<section class="ai-question-card" aria-live="polite"><div class="ai-question-head"><div><span class="eyebrow">ПОПАДАНИЕ · ${esc(question.coordinate)}</span><h2>Вопрос на подтверждение</h2></div></div><div class="ai-question-paper"><h3>${esc(question.prompt)}</h3><div class="ai-answer-options">${question.options.map((option, index) => `<button type="button" class="ai-answer-option" data-action="ai-answer" data-index="${index}"><span>${String.fromCharCode(65 + index)}</span><b>${esc(option)}</b></button>`).join('')}</div><p class="ai-question-footnote">Выбери один вариант ответа. Верный ответ подтвердит попадание и сохранит ход.</p></div></section>`;
  }

  const feedback = aiGame.feedback ? `<section class="ai-feedback ${aiGame.feedback.correct ? 'is-correct' : 'is-wrong'}" role="status" aria-live="polite"><div class="ai-feedback-copy"><b>${esc(aiGame.feedback.title)}</b><p><strong>Правильный ответ:</strong> ${esc(aiGame.feedback.answer)}</p><small>${esc(aiGame.feedback.explanation)}</small></div><button type="button" data-action="ai-dismiss-feedback" aria-label="Закрыть пояснение">×</button></section>` : '';

  const questionIdle = `<div class="ai-question-idle"><div class="ai-question-idle-icon" aria-hidden="true">⌖</div><span class="eyebrow">ВАША КАРТА АТАКИ</span><h2>${active ? 'Выберите координату' : 'Ожидание хода'}</h2><p>${active ? 'Отметьте сектор на поле соперника. Если там окажется корабль, здесь появится вопрос по геометрии.' : 'Состояние игры и результат последнего действия будут показаны здесь.'}</p><div class="ai-question-idle-meta"><span>10 кораблей</span><i></i><span>20 клеток</span></div></div>`;
  const selected = aiGame.selectedShot;
  const shotPanel = active && selected ? `<section class="ai-shot-confirm"><div><span class="ai-shot-label">Выбранная координата</span><b>${esc(coordinateLabel(selected.rowNo, selected.colNo))}</b></div><button type="button" class="button button-primary" data-action="ai-fire-shot">Подтвердить выстрел <span>↗</span></button><button type="button" class="button button-ghost" data-action="ai-clear-shot">Отмена</button></section>` : '';
  const result = aiGame.phase === 'finished' ? `<section class="ai-finish-panel ai-finish-panel--${aiGame.winner}"><div class="ai-finish-stamp">${aiGame.winner === 'player' ? 'VICTORY' : aiGame.winner === 'computer' ? 'DEFEAT' : 'DRAW'}</div><div><h2>${aiGame.winner === 'player' ? 'Победа за вашим экипажем!' : aiGame.winner === 'computer' ? 'Капитан Байт победил' : 'Партия завершена'}</h2><p>Итоговый счёт: <strong>${aiGame.playerScore} : ${aiGame.computerScore}</strong></p></div><button class="button button-primary" type="button" data-action="restart-ai">Новая партия <span>↻</span></button></section>` : '';

  return `<div class="ai-game-screen team-screen">
    <header class="ai-game-header"><div class="ai-game-heading"><h1>Морской бой <em>против компьютера</em></h1></div><div class="ai-opponent-plaque"><span class="ai-opponent-avatar">♜</span><div><b>${esc(aiGame.computerName)}</b><i>Ваш соперник</i></div><span class="ai-status-pulse"></span></div></header>
    <div class="ai-score-strip"><div class="ai-score-card ai-score-card--player">${soloCrestMarkup(aiGame.profile.branding,'medium')}${soloPlayerBadge(aiGame.profile,'medium')}<div class="ai-score-details"><small class="ai-team-label">ВАШ ЭКИПАЖ</small><b class="ai-team-name">${esc(aiGame.profile.teamName)}</b><strong class="ai-team-score">${aiGame.playerScore}<i>баллов</i></strong><small class="ai-captain-name">Игрок: ${esc(aiGame.profile.playerName)}</small><small class="ai-fleet-remaining">Флот: ${remainingPlayer}/20</small></div></div><div class="ai-versus-mark">VS</div><div class="ai-score-card ai-score-card--computer">${teamCrestMarkup(2,'medium')}<div class="ai-score-details"><small class="ai-team-label">СОПЕРНИК</small><b class="ai-team-name">${esc(aiGame.computerName)}</b><strong class="ai-team-score">${aiGame.computerScore}<i>баллов</i></strong><small class="ai-fleet-remaining">Флот: ${remainingComputer}/20</small></div></div></div>
    ${notice}
    <div class="ai-battle-grid">${ownBoard}${targetBoard}<aside class="ai-question-slot">${questionBlock || feedback || questionIdle}</aside></div>
    ${shotPanel}${result}
    <section class="card ai-log-panel"><div class="section-bar"><div><span class="eyebrow">ЖУРНАЛ ИГРЫ</span><h2>Последние события</h2></div><span class="history-count">${aiGame.log.length}</span></div><div class="ai-log-list">${aiGame.log.map((item) => `<div class="ai-log-row"><span>${esc(item.time || '')}</span><p>${esc(item.text)}</p></div>`).join('') || '<p class="small-note">Событий пока нет.</p>'}</div><p class="ai-local-note">Локальная партия: без записи в Supabase и без изменения сетевых комнат.</p></section>
  </div>`;
}

function updateViewNavigation() {
  if (demoButton) {
    demoButton.innerHTML = demoMode ? '<span class="nav-play">←</span> Вернуться к игре' : '<span class="nav-play">▶</span> Демо проекта';
    demoButton.setAttribute('aria-pressed', String(demoMode));
  }
  if (exitButton) {
    exitButton.classList.toggle('hidden', demoMode || (!sessionData && !aiMode));
    exitButton.textContent = aiMode ? 'Выйти из демо-партии' : 'Выйти из комнаты ↗';
  }
}

function render() {
  updateViewNavigation();
  document.body.classList.toggle('ai-view', Boolean(aiMode && aiGame));
  document.body.classList.toggle('ai-battle-view', Boolean(aiMode && aiGame?.stage === 'battle'));
  document.body.classList.toggle('ai-placement-view', Boolean(aiMode && aiGame?.stage === 'placement'));
  root.dataset.aiStage = aiMode && aiGame ? aiGame.stage : '';
  root.dataset.aiHasQuestion = String(Boolean(aiMode && aiGame?.pendingQuestion));
  if (demoMode) {
    root.dataset.view = 'demo';
    root.dataset.role = 'presentation';
    root.innerHTML = renderDemo();
    return;
  }
  if (aiMode && aiGame) {
    root.dataset.view = 'ai-game';
    root.dataset.role = 'team';
    exitButton.classList.remove('hidden');
    root.innerHTML = renderAiGame();
    return;
  }
  if (!sessionData) {
    root.dataset.view = 'home';
    root.dataset.role = 'guest';
    exitButton.classList.add('hidden');
    renderHome();
    return;
  }
  root.dataset.view = sessionData.role === 'teacher' ? 'teacher' : 'team';
  root.dataset.role = sessionData.role;
  exitButton.classList.remove('hidden');
  root.innerHTML = sessionData.role === 'teacher' ? renderTeacher() : renderTeam();
}

function canPlaceShip(ship, ships) {
  const rowEnd = ship.startRow + (ship.orientation === 'vertical' ? ship.length - 1 : 0);
  const colEnd = ship.startCol + (ship.orientation === 'horizontal' ? ship.length - 1 : 0);
  if (rowEnd > 10 || colEnd > 10 || ship.startRow < 1 || ship.startCol < 1) return false;
  const occupied = new Set();
  for (const current of ships) {
    for (let i = 0; i < current.length; i += 1) {
      const r = current.startRow + (current.orientation === 'vertical' ? i : 0);
      const c = current.startCol + (current.orientation === 'horizontal' ? i : 0);
      occupied.add(`${r}:${c}`);
    }
  }
  for (let i = 0; i < ship.length; i += 1) {
    const rowNo = ship.startRow + (ship.orientation === 'vertical' ? i : 0);
    const colNo = ship.startCol + (ship.orientation === 'horizontal' ? i : 0);
    for (let dr = -1; dr <= 1; dr += 1) for (let dc = -1; dc <= 1; dc += 1) {
      if (occupied.has(`${rowNo + dr}:${colNo + dc}`)) return false;
    }
  }
  return true;
}

function addPlacementShip(rowNo, colNo) {
  const count = placementShips.filter((s) => s.length === selectedShipLength).length;
  if (count >= EXPECTED_COUNTS[selectedShipLength]) return toast('Корабли этого размера уже размещены.', 'error');
  const ship = { length: selectedShipLength, orientation: selectedOrientation, startRow: rowNo, startCol: colNo };
  if (!canPlaceShip(ship, placementShips)) return toast('Здесь корабль выходит за границы поля или соприкасается с другим.', 'error');
  placementShips.push(ship);
  render();
}

function randomFleet() {
  const next = generateRandomFleetLayout();
  if (!next) return toast('Не удалось подобрать расстановку. Попробуйте ещё раз.', 'error');
  placementShips = next;
  render();
  toast('Случайная расстановка готова. Проверьте её перед сохранением.', 'success');
}

async function doAction(action, payload = {}, successMessage = '') {
  if (actionInFlight) return;
  setBusy(true);
  try {
    const result = await callApi(action, { ...payload, ...(action === 'get-game-state' || action === 'touch-session' ? {} : { idempotencyKey: uuid() }) });
    if (result?.syncWarning) toast('Действие сохранено, но обновление второго устройства задерживается. Выполняем повторную синхронизацию.', '');
    if (successMessage) toast(successMessage, 'success');
    await refreshState(false);
    return result;
  } catch (error) {
    toast(error.message, 'error');
    await refreshState(false);
    return null;
  } finally { setBusy(false); }
}

async function handleSubmit(event) {
  if (actionInFlight) { event.preventDefault(); return; }
  const form = event.target;
  if (form.id === 'createForm') {
    event.preventDefault();
    setBusy(true);
    try { await createGame(form); }
    catch (error) { toast(error.message, 'error'); }
    finally { setBusy(false); }
  }
  if (form.id === 'joinForm') {
    event.preventDefault();
    setBusy(true);
    try { await joinGame(form.elements.inviteToken.value); }
    catch (error) { toast(error.message, 'error'); }
    finally { setBusy(false); }
  }
}

async function handleClick(event) {
  const button = event.target.closest('[data-action]');
  if (!button || button.disabled || actionInFlight) return;
  const action = button.dataset.action;
  if (action === 'start-ai') { startAiGame(); return; }
  if (aiMode && aiGame) {
    if (action === 'ai-profile-emblem') {
      if (!CREW_EMBLEMS[button.dataset.emblem]) return;
      aiGame.profile.branding.emblem = button.dataset.emblem;
      persistSoloProfile(); render(); return;
    }
    if (action === 'ai-profile-color') {
      if (!CREW_COLORS[button.dataset.color]) return;
      aiGame.profile.branding.color = button.dataset.color;
      persistSoloProfile(); render(); return;
    }
    if (action === 'ai-profile-avatar') {
      if (!SOLO_AVATARS[button.dataset.avatar]) return;
      aiGame.profile.avatar = button.dataset.avatar;
      persistSoloProfile(); render(); return;
    }
    if (action === 'ai-go-placement') {
      aiGame.profile.teamName = String(aiGame.profile.teamName || '').trim().slice(0,40) || 'Морские волки';
      aiGame.profile.playerName = String(aiGame.profile.playerName || '').trim().slice(0,32) || 'Капитан';
      aiGame.playerName = aiGame.profile.teamName; aiGame.captainName = aiGame.profile.playerName;
      persistSoloProfile(); aiGame.stage = 'placement'; aiGame.placementShips = [];
      aiGame.selectedShipLength = 4; aiGame.selectedOrientation = 'horizontal'; render(); return;
    }
    if (action === 'ai-back-profile') { aiGame.stage = 'profile'; render(); return; }
    if (action === 'ai-placement-size') {
      const length = Number(button.dataset.length);
      if ([1,2,3,4].includes(length) && aiPlacementCounts(aiGame.placementShips)[length] < EXPECTED_COUNTS[length]) { aiGame.selectedShipLength = length; render(); }
      return;
    }
    if (action === 'ai-placement-orientation') { aiGame.selectedOrientation = button.dataset.orientation === 'vertical' ? 'vertical' : 'horizontal'; render(); return; }
    if (action === 'ai-placement-undo') { aiGame.placementShips.pop(); render(); return; }
    if (action === 'ai-placement-clear') { aiGame.placementShips = []; aiGame.selectedShipLength = 4; render(); return; }
    if (action === 'ai-placement-random') {
      const generated = generateRandomFleetLayout();
      if (!generated) return toast('Не удалось подобрать расстановку. Попробуйте ещё раз.', 'error');
      aiGame.placementShips = generated; render(); toast('Случайный флот размещён. Его можно изменить.', 'success'); return;
    }
    if (action === 'ai-placement-start') { beginAiBattle(); return; }
    if (action === 'place-cell' && aiGame.stage === 'placement') { addAiPlacementShip(Number(button.dataset.row), Number(button.dataset.col)); return; }
    if (action === 'ai-select-shot') {
      if (aiGame.turn !== 'player' || aiGame.phase !== 'active' || aiGame.busy || aiGame.pendingQuestion) return;
      const rowNo = Number(button.dataset.row), colNo = Number(button.dataset.col);
      if (aiHasShot(aiGame.playerShots, rowNo, colNo)) return toast('Этот сектор уже проверен.', 'error');
      aiGame.selectedShot = { rowNo, colNo }; render(); return;
    }
    if (action === 'ai-clear-shot') { aiGame.selectedShot = null; render(); return; }
    if (action === 'ai-fire-shot') { fireAiPlayerShot(); return; }
    if (action === 'ai-answer') { resolveAiAnswer(Number(button.dataset.index)); return; }
    if (action === 'ai-dismiss-feedback') { aiGame.feedback = null; render(); return; }
    if (action === 'restart-ai') { startAiGame(); return; }
    if (action === 'select-shot' || action === 'fire-shot') return;
  }
  if (action === 'set-crew-color') {
    const slot = Number(button.dataset.slot) === 2 ? 2 : 1;
    const color = button.dataset.color;
    if (!CREW_COLORS[color]) return;
    teamBrandingDraft[`team${slot}`].color = color;
    localStorage.setItem(BRANDING_KEY, JSON.stringify(teamBrandingDraft));
    updateCrewCustomizer(slot);
    return;
  }
  if (action === 'set-crew-emblem') {
    const slot = Number(button.dataset.slot) === 2 ? 2 : 1;
    const emblem = button.dataset.emblem;
    if (!CREW_EMBLEMS[emblem]) return;
    teamBrandingDraft[`team${slot}`].emblem = emblem;
    localStorage.setItem(BRANDING_KEY, JSON.stringify(teamBrandingDraft));
    updateCrewCustomizer(slot);
    return;
  }
  if (action === 'select-ship-size') { selectedShipLength = Number(button.dataset.length); render(); return; }
  if (action === 'select-ship-orientation') { selectedOrientation = button.dataset.orientation === 'vertical' ? 'vertical' : 'horizontal'; render(); return; }
  if (action === 'demo-select-cell') { demoSelectedCell = { rowNo: Number(button.dataset.row), colNo: Number(button.dataset.col) }; render(); return; }
  if (action === 'demo-verdict') { demoVerdict = button.dataset.verdict; render(); return; }
  if (action === 'demo-pause') { demoPaused = !demoPaused; render(); return; }
  if (action === 'demo-stage') { demoStage = Math.max(0, Math.min(DEMO_STAGES.length - 1, Number(button.dataset.stage))); render(); return; }
  if (action === 'demo-prev') { demoStage = Math.max(0, demoStage - 1); render(); return; }
  if (action === 'demo-next') { demoStage = demoStage >= DEMO_STAGES.length - 1 ? 0 : demoStage + 1; render(); return; }
  if (action === 'copy') {
    try { await navigator.clipboard.writeText(button.dataset.copy); toast('Приглашение скопировано.', 'success'); }
    catch { toast('Не удалось скопировать. Выделите текст приглашения вручную.', 'error'); }
    return;
  }
  if (action === 'select-shot') {
    if (!canFire()) return;
    selectedShot = { rowNo: Number(button.dataset.row), colNo: Number(button.dataset.col), coordinate: coordinateLabel(button.dataset.row, button.dataset.col) };
    render();
    return;
  }
  if (action === 'clear-shot') { selectedShot = null; render(); return; }
  if (action === 'fire-shot') {
    if (!selectedShot || !canFire()) return;
    const shot = { rowNo: selectedShot.rowNo, colNo: selectedShot.colNo };
    const result = await doAction('fire-shot', { gameId: sessionData.gameId, ...shot });
    if (result) selectedShot = null;
    await refreshState(false);
    return;
  }
  if (action === 'place-cell') {
    addPlacementShip(Number(button.dataset.row), Number(button.dataset.col));
    return;
  }
  if (action === 'remove-ship') {
    placementShips.splice(Number(button.dataset.index), 1);
    render();
    return;
  }
  if (action === 'clear-fleet') { placementShips = []; render(); return; }
  if (action === 'random-fleet') { randomFleet(); return; }
  if (action === 'save-fleet') {
    const validation = validateFleetPlacement(placementShips);
    if (!validation.valid) return toast(validation.errors.map((e) => e.message).join(' '), 'error');
    await doAction('place-fleet', { gameId: sessionData.gameId, ships: placementShips }, 'Расстановка сохранена на сервере.');
    return;
  }
  if (action === 'confirm-fleet') {
    await doAction('confirm-fleet', { gameId: sessionData.gameId }, 'Готовность подтверждена.');
    return;
  }
  if (action === 'start-game') { await doAction('start-game', { gameId: sessionData.gameId }, 'Сражение началось!'); return; }
  if (action === 'judge') {
    const attemptId = snapshot?.pendingAttempt?.attemptId;
    if (!attemptId) return toast('Нет вопроса, ожидающего проверки.', 'error');
    await doAction('judge-answer', { gameId: sessionData.gameId, attemptId, verdict: button.dataset.verdict }, 'Результат проверки зафиксирован.');
    return;
  }
  if (action === 'pause') { await doAction('pause-game', { gameId: sessionData.gameId }, 'Игра приостановлена.'); return; }
  if (action === 'resume') { await doAction('resume-game', { gameId: sessionData.gameId }, 'Игра продолжена.'); return; }
  if (action === 'undo') {
    const last = snapshot?.attempts?.at(-1);
    if (!last?.id) return toast('Нет решения, которое можно отменить.', 'error');
    if (!confirm('Отменить последнее решение ведущего? Изменения счёта и состояния клетки будут восстановлены.')) return;
    await doAction('undo-last-judgment', { gameId: sessionData.gameId, attemptId: last.id }, 'Последнее решение отменено.');
    return;
  }
  if (action === 'finish') {
    const reason = prompt('Укажите причину досрочного завершения партии:', 'Завершено ведущим досрочно');
    if (!reason?.trim()) return;
    if (!confirm('Досрочно завершить партию? Победитель определяться не будет.')) return;
    await doAction('finish-game', { gameId: sessionData.gameId, reason: reason.trim() }, 'Партия завершена.');
    return;
  }
}

root.addEventListener('submit', handleSubmit);
root.addEventListener('click', handleClick);
root.addEventListener('input', (event) => {
  if (aiMode && aiGame?.profile && event.target.id === 'aiTeamName') {
    aiGame.profile.teamName = event.target.value.slice(0,40); aiGame.playerName = aiGame.profile.teamName; persistSoloProfile();
    const preview = root.querySelector('.ai-profile-preview-team'); if (preview) preview.textContent = aiGame.profile.teamName || 'Новый экипаж';
  }
  if (aiMode && aiGame?.profile && event.target.id === 'aiCaptainName') {
    aiGame.profile.playerName = event.target.value.slice(0,32); aiGame.captainName = aiGame.profile.playerName; persistSoloProfile();
    const preview = root.querySelector('.ai-profile-preview-player'); if (preview) preview.textContent = aiGame.profile.playerName || 'Капитан';
  }
  if (event.target.id === 'team1' || event.target.id === 'team2') {
    const preview = root.querySelector(`#crew-builder-${event.target.id === 'team1' ? 1 : 2} .crew-preview-name`);
    if (preview) preview.textContent = event.target.value || 'Новый экипаж';
  }
});
root.addEventListener('change', (event) => {
  if (event.target.id === 'shipLength') selectedShipLength = Number(event.target.value);
  if (event.target.id === 'shipOrientation') selectedOrientation = event.target.value;
});
demoButton?.addEventListener('click', async () => {
  demoMode = !demoMode;
  if (demoMode) {
    demoStage = 0;
    // Freeze this device's game polling while the presentation is open.
    // The server-side match is not changed; state is refreshed on return.
    stopRealtime();
    render();
    return;
  }
  render();
  if (sessionData?.gameId) {
    await refreshState(false);
    await startRealtime();
  }
});

exitButton.addEventListener('click', () => {
  if (aiMode) {
    if (confirm('Завершить локальную демо-партию и вернуться на главный экран?')) leaveAiGame();
    return;
  }
  if (confirm('Выйти из этой игровой комнаты на данном устройстве? Сама партия не будет удалена.')) leaveRoom();
});

async function boot() {
  if (!hasConfig()) {
    setConnection(false, 'Ожидается настройка');
    if (sessionData?.gameId) {
      root.innerHTML = `<section class="panel narrow"><span class="eyebrow">Сохранённая игровая сессия</span><h1 class="page-heading">Подключение не настроено</h1><p class="page-subtitle">Сведения о комнате сохранены в этом браузере, но для восстановления подключения необходимо заполнить <code>config.js</code> параметрами Supabase.</p><div class="notice warning">Скопируйте <code>config.example.js</code> в <code>config.js</code>, добавьте URL проекта и publishable key, затем обновите страницу.</div></section>`;
    } else renderHome();
    return;
  }

  // Do not load Supabase on the landing page. The offline solo mode is truly
  // local; the network client is initialized only for a saved room, an invite,
  // or when a teacher/student explicitly creates or joins a room.
  if (!sessionData?.gameId && !inviteFromUrl()) {
    setConnection(false, 'Готово к автономному режиму');
    renderHome();
    return;
  }

  try {
    await ensureSupabaseReady();
    setConnection(true, 'Сервис доступен');
    if (sessionData?.gameId) {
      await ensureAuth();
      await enterRoom();
    } else if (inviteFromUrl()) {
      await joinGame(location.href);
    } else render();
  } catch (error) {
    setConnection(false, 'Ошибка настройки');
    renderHome();
    toast(error.message, 'error');
  }
}

boot();
