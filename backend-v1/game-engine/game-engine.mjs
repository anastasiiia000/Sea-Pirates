/**
 * Pure domain rules for the educational Battleship game.
 * This module has no Supabase, DOM, or network dependencies and can be reused
 * by the server implementation and automated tests.
 */

export const BOARD_SIZE = 10;
export const COLUMN_LABELS = Object.freeze(['А', 'Б', 'В', 'Г', 'Д', 'Е', 'Ж', 'З', 'И', 'К']);
export const QUESTION_IDS = Object.freeze(Array.from({ length: 79 }, (_, index) => index + 1));
export const REQUIRED_FLEET_LENGTHS = Object.freeze([4, 3, 3, 2, 2, 2, 1, 1, 1, 1]);

const EXPECTED_LENGTH_COUNTS = new Map([[1, 4], [2, 3], [3, 2], [4, 1]]);
const VALID_ORIENTATIONS = new Set(['horizontal', 'vertical']);

export class GameRuleError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'GameRuleError';
    this.code = code;
    this.details = details;
  }
}

function isIntegerInRange(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max;
}

function coordinateKey(rowNo, colNo) {
  return `${rowNo}:${colNo}`;
}

export function formatCoordinate(rowNo, colNo) {
  if (!isIntegerInRange(rowNo, 1, BOARD_SIZE) || !isIntegerInRange(colNo, 1, BOARD_SIZE)) {
    throw new GameRuleError('INVALID_COORDINATE', 'Координата должна находиться в пределах поля 10 × 10.', { rowNo, colNo });
  }
  return `${COLUMN_LABELS[colNo - 1]}${rowNo}`;
}

export function parseCoordinate(label) {
  if (typeof label !== 'string') {
    throw new GameRuleError('INVALID_COORDINATE', 'Координата должна быть строкой, например Б7.');
  }
  const match = label.trim().toUpperCase().match(/^([АБВГДЕЖЗИК])(10|[1-9])$/u);
  if (!match) {
    throw new GameRuleError('INVALID_COORDINATE', 'Не удалось распознать координату. Используйте букву столбца и номер строки.');
  }
  const colNo = COLUMN_LABELS.indexOf(match[1]) + 1;
  const rowNo = Number(match[2]);
  return { rowNo, colNo };
}

export function getShipCells(ship) {
  if (!ship || typeof ship !== 'object') {
    throw new GameRuleError('INVALID_SHIP', 'Не заданы параметры корабля.');
  }
  const { length, orientation, startRow, startCol } = ship;
  if (!isIntegerInRange(length, 1, 4)) {
    throw new GameRuleError('INVALID_SHIP_LENGTH', 'Длина корабля должна составлять от 1 до 4 клеток.', { length });
  }
  if (!VALID_ORIENTATIONS.has(orientation)) {
    throw new GameRuleError('INVALID_ORIENTATION', 'Направление корабля должно быть horizontal или vertical.', { orientation });
  }
  if (!isIntegerInRange(startRow, 1, BOARD_SIZE) || !isIntegerInRange(startCol, 1, BOARD_SIZE)) {
    throw new GameRuleError('INVALID_COORDINATE', 'Начальная координата корабля находится за пределами поля.', { startRow, startCol });
  }

  return Array.from({ length }, (_, index) => ({
    rowNo: startRow + (orientation === 'vertical' ? index : 0),
    colNo: startCol + (orientation === 'horizontal' ? index : 0),
  }));
}

/**
 * Validate the complete fleet. A valid fleet is exactly:
 * 1 × 4-cell, 2 × 3-cell, 3 × 2-cell, 4 × 1-cell ships.
 * Ships may not touch, including diagonally.
 */
export function validateFleetPlacement(ships) {
  const errors = [];
  if (!Array.isArray(ships)) {
    return { valid: false, errors: [{ code: 'FLEET_NOT_ARRAY', message: 'Флот должен быть представлен списком кораблей.' }] };
  }

  if (ships.length !== REQUIRED_FLEET_LENGTHS.length) {
    errors.push({
      code: 'FLEET_SHIP_COUNT',
      message: `Необходимо разместить ровно ${REQUIRED_FLEET_LENGTHS.length} кораблей.`,
      expected: REQUIRED_FLEET_LENGTHS.length,
      actual: ships.length,
    });
  }

  const actualCounts = new Map();
  for (const ship of ships) {
    if (ship && Number.isInteger(ship.length)) {
      actualCounts.set(ship.length, (actualCounts.get(ship.length) ?? 0) + 1);
    }
  }
  for (const [length, expected] of EXPECTED_LENGTH_COUNTS) {
    const actual = actualCounts.get(length) ?? 0;
    if (actual !== expected) {
      errors.push({
        code: 'FLEET_COMPOSITION',
        message: `Кораблей длиной ${length}: должно быть ${expected}, сейчас ${actual}.`,
        length,
        expected,
        actual,
      });
    }
  }

  const normalizedShips = [];
  const occupied = new Map();
  const seenShipIds = new Set();

  ships.forEach((ship, index) => {
    try {
      const cells = getShipCells(ship);
      const id = typeof ship.id === 'string' && ship.id.length > 0 ? ship.id : `ship-${index + 1}`;
      if (seenShipIds.has(id)) {
        errors.push({ code: 'DUPLICATE_SHIP_ID', message: `Идентификатор корабля ${id} повторяется.`, shipId: id });
      }
      seenShipIds.add(id);
      for (const cell of cells) {
        if (!isIntegerInRange(cell.rowNo, 1, BOARD_SIZE) || !isIntegerInRange(cell.colNo, 1, BOARD_SIZE)) {
          errors.push({
            code: 'SHIP_OUT_OF_BOUNDS',
            message: `Корабль ${id} выходит за границы поля.`,
            shipId: id,
            cell,
          });
          continue;
        }
        const key = coordinateKey(cell.rowNo, cell.colNo);
        const previous = occupied.get(key);
        if (previous) {
          errors.push({
            code: 'SHIP_OVERLAP',
            message: `Корабли ${previous} и ${id} занимают одну клетку.`,
            shipIds: [previous, id],
            cell,
          });
        } else {
          occupied.set(key, id);
        }
      }
      normalizedShips.push({ id, length: ship.length, orientation: ship.orientation, startRow: ship.startRow, startCol: ship.startCol, cells });
    } catch (error) {
      errors.push({ code: error.code ?? 'INVALID_SHIP', message: error.message, shipIndex: index });
    }
  });

  // Compare cells belonging to different ships; touching at an edge or corner is forbidden.
  for (const [key, shipId] of occupied) {
    const [rowNo, colNo] = key.split(':').map(Number);
    for (let rowOffset = -1; rowOffset <= 1; rowOffset += 1) {
      for (let colOffset = -1; colOffset <= 1; colOffset += 1) {
        if (rowOffset === 0 && colOffset === 0) continue;
        const neighbourId = occupied.get(coordinateKey(rowNo + rowOffset, colNo + colOffset));
        if (neighbourId && neighbourId !== shipId && shipId < neighbourId) {
          errors.push({
            code: 'SHIPS_TOUCH',
            message: `Корабли ${shipId} и ${neighbourId} соприкасаются.`,
            shipIds: [shipId, neighbourId],
            cells: [{ rowNo, colNo }, { rowNo: rowNo + rowOffset, colNo: colNo + colOffset }],
          });
        }
      }
    }
  }

  const uniqueErrors = [];
  const seenErrorKeys = new Set();
  for (const error of errors) {
    const key = `${error.code}:${JSON.stringify(error.shipIds ?? error.cell ?? error.shipIndex ?? error.length ?? '')}`;
    if (!seenErrorKeys.has(key)) {
      seenErrorKeys.add(key);
      uniqueErrors.push(error);
    }
  }

  return {
    valid: uniqueErrors.length === 0,
    errors: uniqueErrors,
    totalCells: normalizedShips.reduce((sum, ship) => sum + ship.cells.length, 0),
    ships: uniqueErrors.length === 0 ? normalizedShips : undefined,
  };
}

export function drawNextQuestion({ questionIds = QUESTION_IDS, usedQuestionIds = [], deckCycle = 1, random = Math.random } = {}) {
  if (!Array.isArray(questionIds) || questionIds.length === 0) {
    throw new GameRuleError('QUESTION_BANK_EMPTY', 'Банк вопросов пуст.');
  }
  if (new Set(questionIds).size !== questionIds.length || questionIds.some((id) => !Number.isInteger(id) || id < 1)) {
    throw new GameRuleError('QUESTION_BANK_INVALID', 'Идентификаторы вопросов должны быть уникальными положительными числами.');
  }
  if (!Number.isInteger(deckCycle) || deckCycle < 1 || typeof random !== 'function') {
    throw new GameRuleError('QUESTION_DECK_STATE_INVALID', 'Некорректное состояние колоды вопросов.');
  }

  const bank = new Set(questionIds);
  const used = new Set(usedQuestionIds.filter((id) => bank.has(id)));
  let nextCycle = deckCycle;
  let available = questionIds.filter((id) => !used.has(id));
  let cycleReset = false;

  if (available.length === 0) {
    nextCycle += 1;
    available = [...questionIds];
    cycleReset = true;
  }

  const randomValue = random();
  if (typeof randomValue !== 'number' || randomValue < 0 || randomValue >= 1) {
    throw new GameRuleError('RANDOM_SOURCE_INVALID', 'Источник случайного выбора должен возвращать число от 0 до 1.');
  }
  const questionId = available[Math.floor(randomValue * available.length)];
  const nextUsed = cycleReset ? [questionId] : [...used, questionId];

  return {
    questionId,
    deckCycle: nextCycle,
    usedQuestionIds: nextUsed,
    cycleReset,
    remainingInCycle: available.length - 1,
  };
}

function findTeam(game, teamId) {
  return game.teams?.find((team) => team.id === teamId);
}

function getOpponent(game, teamId) {
  const opponents = game.teams?.filter((team) => team.id !== teamId) ?? [];
  if (opponents.length !== 1) {
    throw new GameRuleError('INVALID_TEAMS', 'Для игры должны быть заданы ровно две команды.');
  }
  return opponents[0];
}

function findShipAt(team, rowNo, colNo) {
  for (const ship of team.ships ?? []) {
    const cells = getShipCells(ship);
    if (cells.some((cell) => cell.rowNo === rowNo && cell.colNo === colNo)) return ship;
  }
  return null;
}

function isCoordinateUnavailable(attempts, attackingTeamId, defendingTeamId, rowNo, colNo) {
  return attempts.some((attempt) =>
    attempt.attackingTeamId === attackingTeamId
    && attempt.defendingTeamId === defendingTeamId
    && attempt.rowNo === rowNo
    && attempt.colNo === colNo
    && ['miss', 'pending', 'confirmed_hit'].includes(attempt.result)
  );
}

function assertActiveTeamState(game, teamId) {
  if (!game || !Array.isArray(game.teams) || game.teams.length !== 2) {
    throw new GameRuleError('INVALID_GAME_STATE', 'Игровое состояние должно содержать две команды.');
  }
  if (game.isPaused) throw new GameRuleError('GAME_PAUSED', 'Игра приостановлена.');
  if (game.phase === 'pending_answer' || game.pendingAttemptId) {
    throw new GameRuleError('ANSWER_PENDING', 'Сначала необходимо завершить проверку предыдущего вопроса.');
  }
  if (game.phase !== 'active') throw new GameRuleError('GAME_NOT_ACTIVE', 'Сейчас нельзя совершить игровой ход.');
  if (game.activeTeamId !== teamId) throw new GameRuleError('NOT_YOUR_TURN', 'Сейчас ход другой команды.');
  if (!findTeam(game, teamId)) throw new GameRuleError('TEAM_NOT_FOUND', 'Команда не найдена в этой игре.');
}

/**
 * Register one shot. A hit creates a pending question; it is not damage yet.
 * A miss immediately transfers the turn. Caller must generate attemptId on server.
 */
export function prepareShot(game, {
  teamId,
  rowNo,
  colNo,
  attemptId,
  idempotencyKey,
  questionIds = QUESTION_IDS,
  random = Math.random,
  now = new Date().toISOString(),
} = {}) {
  assertActiveTeamState(game, teamId);
  if (!isIntegerInRange(rowNo, 1, BOARD_SIZE) || !isIntegerInRange(colNo, 1, BOARD_SIZE)) {
    throw new GameRuleError('INVALID_COORDINATE', 'Выбранная координата находится за пределами поля.', { rowNo, colNo });
  }
  if (typeof attemptId !== 'string' || attemptId.length < 1) {
    throw new GameRuleError('ATTEMPT_ID_REQUIRED', 'Сервер должен создать идентификатор попытки.');
  }
  if (typeof idempotencyKey !== 'string' || idempotencyKey.length < 1) {
    throw new GameRuleError('IDEMPOTENCY_KEY_REQUIRED', 'Для выстрела необходим ключ защиты от повторного запроса.');
  }
  if ((game.attempts ?? []).some((attempt) => attempt.idempotencyKey === idempotencyKey)) {
    throw new GameRuleError('DUPLICATE_REQUEST', 'Этот запрос уже был обработан.');
  }
  if ((game.attempts ?? []).some((attempt) => attempt.id === attemptId)) {
    throw new GameRuleError('DUPLICATE_ATTEMPT_ID', 'Идентификатор попытки уже использован.');
  }

  const defendingTeam = getOpponent(game, teamId);
  const attackingTeam = findTeam(game, teamId);
  if (!defendingTeam || !attackingTeam) throw new GameRuleError('TEAM_NOT_FOUND', 'Одна из команд не найдена.');

  if (isCoordinateUnavailable(game.attempts ?? [], teamId, defendingTeam.id, rowNo, colNo)) {
    throw new GameRuleError('COORDINATE_ALREADY_USED', 'По этой координате уже был засчитан промах или попадание.');
  }

  const ship = findShipAt(defendingTeam, rowNo, colNo);
  const attempt = {
    id: attemptId,
    gameId: game.id,
    attackingTeamId: attackingTeam.id,
    defendingTeamId: defendingTeam.id,
    rowNo,
    colNo,
    result: ship ? 'pending' : 'miss',
    questionId: null,
    idempotencyKey,
    createdAt: now,
    resolvedAt: ship ? null : now,
  };

  const next = structuredClone(game);
  next.attempts = [...(next.attempts ?? []), attempt];

  if (!ship) {
    next.activeTeamId = defendingTeam.id;
    return {
      state: next,
      attempt,
      event: {
        type: 'shot_missed',
        teamId,
        defendingTeamId: defendingTeam.id,
        coordinate: formatCoordinate(rowNo, colNo),
        nextActiveTeamId: defendingTeam.id,
      },
    };
  }

  const draw = drawNextQuestion({
    questionIds,
    usedQuestionIds: next.usedQuestionIds ?? [],
    deckCycle: next.deckCycle ?? 1,
    random,
  });
  attempt.questionId = draw.questionId;
  next.attempts[next.attempts.length - 1] = attempt;
  next.phase = 'pending_answer';
  next.pendingAttemptId = attempt.id;
  next.usedQuestionIds = draw.usedQuestionIds;
  next.deckCycle = draw.deckCycle;

  return {
    state: next,
    attempt,
    event: {
      type: 'question_required',
      teamId,
      defendingTeamId: defendingTeam.id,
      coordinate: formatCoordinate(rowNo, colNo),
      questionId: draw.questionId,
      attemptId: attempt.id,
      deckCycle: draw.deckCycle,
      cycleReset: draw.cycleReset,
    },
  };
}

function confirmedCoordinatesForAttemptSet(attempts, attackingTeamId, defendingTeamId) {
  return new Set(
    attempts
      .filter((attempt) => attempt.attackingTeamId === attackingTeamId
        && attempt.defendingTeamId === defendingTeamId
        && attempt.result === 'confirmed_hit')
      .map((attempt) => coordinateKey(attempt.rowNo, attempt.colNo)),
  );
}

function isShipDestroyed(ship, confirmedCoordinates) {
  return getShipCells(ship).every((cell) => confirmedCoordinates.has(coordinateKey(cell.rowNo, cell.colNo)));
}

function isFleetDestroyed(team, confirmedCoordinates) {
  return (team.ships ?? []).length > 0
    && team.ships.every((ship) => isShipDestroyed(ship, confirmedCoordinates));
}

/** Resolve the currently pending question as a teacher. */
export function judgePendingAnswer(game, {
  teacherId,
  attemptId,
  verdict,
  now = new Date().toISOString(),
} = {}) {
  if (!game || !Array.isArray(game.teams) || game.teams.length !== 2) {
    throw new GameRuleError('INVALID_GAME_STATE', 'Некорректное игровое состояние.');
  }
  if (game.isPaused) throw new GameRuleError('GAME_PAUSED', 'Игра приостановлена.');
  if (game.phase !== 'pending_answer' || !game.pendingAttemptId) {
    throw new GameRuleError('NO_PENDING_ANSWER', 'Сейчас нет вопроса, ожидающего проверки.');
  }
  if (game.pendingAttemptId !== attemptId) {
    throw new GameRuleError('ATTEMPT_MISMATCH', 'Этот вопрос уже не является активным.');
  }
  if (!['correct', 'incorrect', 'no_answer'].includes(verdict)) {
    throw new GameRuleError('INVALID_VERDICT', 'Допустимые решения: correct, incorrect или no_answer.');
  }

  const next = structuredClone(game);
  const attempt = next.attempts.find((item) => item.id === attemptId);
  if (!attempt || attempt.result !== 'pending') {
    throw new GameRuleError('ATTEMPT_ALREADY_RESOLVED', 'Попытка уже обработана.');
  }
  const attacker = findTeam(next, attempt.attackingTeamId);
  const defender = findTeam(next, attempt.defendingTeamId);
  if (!attacker || !defender) throw new GameRuleError('TEAM_NOT_FOUND', 'Команда из попытки не найдена.');

  attempt.resolvedAt = now;
  attempt.judgedBy = teacherId ?? null;
  next.pendingAttemptId = null;
  next.phase = 'active';

  if (verdict === 'correct') {
    attempt.result = 'confirmed_hit';
    attacker.score = (attacker.score ?? 0) + 1;

    const confirmedCoordinates = confirmedCoordinatesForAttemptSet(next.attempts, attacker.id, defender.id);
    const hitShip = findShipAt(defender, attempt.rowNo, attempt.colNo);
    const shipDestroyed = hitShip ? isShipDestroyed(hitShip, confirmedCoordinates) : false;
    if (shipDestroyed) defender.destroyedShips = (defender.destroyedShips ?? 0) + 1;

    const fleetDestroyed = isFleetDestroyed(defender, confirmedCoordinates);
    if (fleetDestroyed) {
      next.phase = 'finished';
      next.winnerTeamId = attacker.id;
      next.finishedAt = now;
    }

    return {
      state: next,
      event: {
        type: fleetDestroyed ? 'fleet_destroyed' : shipDestroyed ? 'ship_destroyed' : 'hit_confirmed',
        attemptId,
        attackingTeamId: attacker.id,
        defendingTeamId: defender.id,
        coordinate: formatCoordinate(attempt.rowNo, attempt.colNo),
        score: attacker.score,
        shipDestroyed,
        fleetDestroyed,
        winnerTeamId: fleetDestroyed ? attacker.id : null,
        nextActiveTeamId: fleetDestroyed ? null : attacker.id,
      },
    };
  }

  attempt.result = verdict === 'incorrect' ? 'wrong_answer' : 'no_answer';
  next.activeTeamId = defender.id;
  return {
    state: next,
    event: {
      type: verdict === 'incorrect' ? 'answer_incorrect' : 'answer_not_given',
      attemptId,
      attackingTeamId: attacker.id,
      defendingTeamId: defender.id,
      coordinate: formatCoordinate(attempt.rowNo, attempt.colNo),
      score: attacker.score ?? 0,
      nextActiveTeamId: defender.id,
    },
  };
}

export function setGamePaused(game, { actorRole, paused } = {}) {
  if (actorRole !== 'teacher') throw new GameRuleError('FORBIDDEN', 'Приостанавливать и продолжать игру может только ведущий.');
  if (!game || !['active', 'pending_answer'].includes(game.phase)) {
    throw new GameRuleError('GAME_NOT_PAUSABLE', 'Игру нельзя приостановить или продолжить на текущем этапе.');
  }
  if (typeof paused !== 'boolean') throw new GameRuleError('INVALID_PAUSE_VALUE', 'Параметр paused должен быть логическим значением.');
  return { ...structuredClone(game), isPaused: paused };
}

/** Role-filtered snapshots. Never send the full game object to a client. */
export function createRoleSnapshot(game, { role, teamId } = {}) {
  if (role === 'teacher') {
    return {
      role,
      game: {
        id: game.id,
        phase: game.phase,
        isPaused: Boolean(game.isPaused),
        activeTeamId: game.activeTeamId,
        pendingAttemptId: game.pendingAttemptId ?? null,
        winnerTeamId: game.winnerTeamId ?? null,
      },
      teams: game.teams.map((team) => ({ id: team.id, name: team.name, score: team.score ?? 0, destroyedShips: team.destroyedShips ?? 0, fleetReady: Boolean(team.fleetReady) })),
      pendingAttempt: game.attempts.find((attempt) => attempt.id === game.pendingAttemptId) ?? null,
      attempts: (game.attempts ?? []).map((attempt) => ({ ...attempt })),
    };
  }

  if (role !== 'team' || !teamId || !findTeam(game, teamId)) {
    throw new GameRuleError('FORBIDDEN', 'Невозможно сформировать представление для этой роли.');
  }

  const ownTeam = findTeam(game, teamId);
  const opponent = getOpponent(game, teamId);
  return {
    role,
    teamId,
    game: {
      id: game.id,
      phase: game.phase,
      isPaused: Boolean(game.isPaused),
      activeTeamId: game.activeTeamId,
      winnerTeamId: game.winnerTeamId ?? null,
    },
    teams: game.teams.map((team) => ({ id: team.id, name: team.name, score: team.score ?? 0, destroyedShips: team.destroyedShips ?? 0, fleetReady: Boolean(team.fleetReady) })),
    ownFleet: (ownTeam.ships ?? []).map((ship) => ({ ...ship, cells: getShipCells(ship) })),
    // Opponent fleet is intentionally omitted.
    opponentShots: (game.attempts ?? [])
      // Only durable public marks are shown. Pending, wrong, and unanswered hits
      // are not rendered on the defending team's board.
      .filter((attempt) => attempt.attackingTeamId === opponent.id
        && attempt.defendingTeamId === teamId
        && ['miss', 'confirmed_hit'].includes(attempt.result))
      .map((attempt) => ({ rowNo: attempt.rowNo, colNo: attempt.colNo, result: attempt.result })),
    ownShots: (game.attempts ?? [])
      .filter((attempt) => attempt.attackingTeamId === teamId)
      .map((attempt) => ({ rowNo: attempt.rowNo, colNo: attempt.colNo, result: attempt.result, questionId: attempt.questionId })),
    // Question content is fetched separately from a protected endpoint after the attempt is created.
  };
}
