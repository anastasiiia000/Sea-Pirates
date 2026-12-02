import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatCoordinate,
  parseCoordinate,
  validateFleetPlacement,
  drawNextQuestion,
  prepareShot,
  judgePendingAnswer,
  setGamePaused,
  createRoleSnapshot,
} from './game-engine.mjs';

const fleet = [
  { id: 'L1', length: 4, orientation: 'horizontal', startRow: 1, startCol: 1 },
  { id: 'C1', length: 3, orientation: 'horizontal', startRow: 3, startCol: 1 },
  { id: 'C2', length: 3, orientation: 'horizontal', startRow: 5, startCol: 1 },
  { id: 'D1', length: 2, orientation: 'horizontal', startRow: 7, startCol: 1 },
  { id: 'D2', length: 2, orientation: 'horizontal', startRow: 7, startCol: 4 },
  { id: 'D3', length: 2, orientation: 'horizontal', startRow: 7, startCol: 7 },
  { id: 'B1', length: 1, orientation: 'horizontal', startRow: 9, startCol: 1 },
  { id: 'B2', length: 1, orientation: 'horizontal', startRow: 9, startCol: 4 },
  { id: 'B3', length: 1, orientation: 'horizontal', startRow: 9, startCol: 7 },
  { id: 'B4', length: 1, orientation: 'horizontal', startRow: 9, startCol: 10 },
];

function makeGame({ targetFleet = fleet } = {}) {
  return {
    id: 'game-1',
    phase: 'active',
    isPaused: false,
    activeTeamId: 'A',
    pendingAttemptId: null,
    winnerTeamId: null,
    deckCycle: 1,
    usedQuestionIds: [],
    teams: [
      { id: 'A', name: 'Геометры', score: 0, destroyedShips: 0, ships: structuredClone(fleet) },
      { id: 'B', name: 'Стереометры', score: 0, destroyedShips: 0, ships: structuredClone(targetFleet) },
    ],
    attempts: [],
  };
}

function hitAttempt(game, { rowNo = 1, colNo = 1, attemptId = 'attempt-1', key = 'key-1' } = {}) {
  return prepareShot(game, {
    teamId: 'A', rowNo, colNo, attemptId, idempotencyKey: key,
    questionIds: [16, 19, 27], random: () => 0,
  });
}

test('coordinate formatting and parsing use the Russian board labels', () => {
  assert.equal(formatCoordinate(7, 2), 'Б7');
  assert.deepEqual(parseCoordinate('Б7'), { rowNo: 7, colNo: 2 });
  assert.deepEqual(parseCoordinate('К10'), { rowNo: 10, colNo: 10 });
  assert.throws(() => parseCoordinate('Ё3'), { code: 'INVALID_COORDINATE' });
});

test('the standard fleet is valid and contains exactly 20 cells', () => {
  const result = validateFleetPlacement(fleet);
  assert.equal(result.valid, true, JSON.stringify(result.errors));
  assert.equal(result.totalCells, 20);
});

test('fleet validation rejects an incorrect ship count', () => {
  const result = validateFleetPlacement(fleet.slice(1));
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => error.code === 'FLEET_SHIP_COUNT'));
});

test('fleet validation rejects ships extending beyond the board', () => {
  const invalid = structuredClone(fleet);
  invalid[0].startCol = 8;
  const result = validateFleetPlacement(invalid);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => error.code === 'SHIP_OUT_OF_BOUNDS'));
});

test('fleet validation rejects overlap', () => {
  const invalid = structuredClone(fleet);
  invalid[1] = { ...invalid[1], startRow: 1, startCol: 3 };
  const result = validateFleetPlacement(invalid);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => error.code === 'SHIP_OVERLAP'));
});

test('fleet validation rejects diagonal touching', () => {
  const invalid = structuredClone(fleet);
  invalid[1] = { ...invalid[1], startRow: 2, startCol: 5 };
  const result = validateFleetPlacement(invalid);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => error.code === 'SHIPS_TOUCH'));
});

test('fleet validation accepts separated ships in straight lines', () => {
  assert.equal(validateFleetPlacement(fleet).valid, true);
});

test('question draw does not repeat within a cycle and starts a new cycle when exhausted', () => {
  const first = drawNextQuestion({ questionIds: [1, 2], usedQuestionIds: [], deckCycle: 1, random: () => 0.9 });
  assert.equal(first.questionId, 2);
  assert.equal(first.deckCycle, 1);
  const second = drawNextQuestion({ questionIds: [1, 2], usedQuestionIds: first.usedQuestionIds, deckCycle: 1, random: () => 0 });
  assert.equal(second.questionId, 1);
  assert.equal(second.remainingInCycle, 0);
  const third = drawNextQuestion({ questionIds: [1, 2], usedQuestionIds: second.usedQuestionIds, deckCycle: 1, random: () => 0.9 });
  assert.equal(third.questionId, 2);
  assert.equal(third.deckCycle, 2);
  assert.equal(third.cycleReset, true);
});

test('a miss changes the active team and does not request a question', () => {
  const game = makeGame();
  const result = prepareShot(game, {
    teamId: 'A', rowNo: 10, colNo: 5, attemptId: 'miss-1', idempotencyKey: 'miss-key',
    questionIds: [1, 2], random: () => 0,
  });
  assert.equal(result.attempt.result, 'miss');
  assert.equal(result.attempt.questionId, null);
  assert.equal(result.state.activeTeamId, 'B');
  assert.equal(result.state.phase, 'active');
});

test('a hit becomes pending and reveals only a question identifier to the domain event', () => {
  const result = hitAttempt(makeGame());
  assert.equal(result.attempt.result, 'pending');
  assert.equal(result.attempt.questionId, 16);
  assert.equal(result.state.phase, 'pending_answer');
  assert.equal(result.state.activeTeamId, 'A');
  assert.equal(result.state.pendingAttemptId, 'attempt-1');
  assert.equal(result.event.type, 'question_required');
});

test('no further shot is allowed while an answer is pending', () => {
  const pending = hitAttempt(makeGame()).state;
  assert.throws(() => prepareShot(pending, {
    teamId: 'A', rowNo: 10, colNo: 5, attemptId: 'attempt-2', idempotencyKey: 'key-2',
  }), { code: 'ANSWER_PENDING' });
});

test('a correct answer confirms damage, awards one point, and keeps the turn', () => {
  const pending = hitAttempt(makeGame()).state;
  const result = judgePendingAnswer(pending, { teacherId: 'teacher-1', attemptId: 'attempt-1', verdict: 'correct' });
  assert.equal(result.state.attempts[0].result, 'confirmed_hit');
  assert.equal(result.state.teams[0].score, 1);
  assert.equal(result.state.activeTeamId, 'A');
  assert.equal(result.state.phase, 'active');
  assert.equal(result.state.teams[1].destroyedShips, 0);
});

test('an incorrect answer does not damage the ship and transfers the turn', () => {
  const pending = hitAttempt(makeGame()).state;
  const result = judgePendingAnswer(pending, { teacherId: 'teacher-1', attemptId: 'attempt-1', verdict: 'incorrect' });
  assert.equal(result.state.attempts[0].result, 'wrong_answer');
  assert.equal(result.state.teams[0].score, 0);
  assert.equal(result.state.activeTeamId, 'B');
  assert.equal(result.state.phase, 'active');
});

test('no answer does not damage the ship and transfers the turn', () => {
  const pending = hitAttempt(makeGame()).state;
  const result = judgePendingAnswer(pending, { teacherId: 'teacher-1', attemptId: 'attempt-1', verdict: 'no_answer' });
  assert.equal(result.state.attempts[0].result, 'no_answer');
  assert.equal(result.state.teams[0].score, 0);
  assert.equal(result.state.activeTeamId, 'B');
});

test('coordinate can be tried again after an incorrect answer', () => {
  const pending = hitAttempt(makeGame()).state;
  const rejected = judgePendingAnswer(pending, { teacherId: 'teacher-1', attemptId: 'attempt-1', verdict: 'incorrect' }).state;
  rejected.activeTeamId = 'A'; // Simulate the team's next turn after the opponent's move.
  const retry = prepareShot(rejected, {
    teamId: 'A', rowNo: 1, colNo: 1, attemptId: 'attempt-2', idempotencyKey: 'key-2',
    questionIds: [16, 19, 27], random: () => 0.5,
  });
  assert.equal(retry.attempt.result, 'pending');
  assert.equal(retry.attempt.questionId, 27);
});

test('coordinate cannot be tried again after a miss or confirmed hit', () => {
  const missed = prepareShot(makeGame(), {
    teamId: 'A', rowNo: 10, colNo: 5, attemptId: 'miss-1', idempotencyKey: 'key-miss',
  }).state;
  missed.activeTeamId = 'A';
  assert.throws(() => prepareShot(missed, {
    teamId: 'A', rowNo: 10, colNo: 5, attemptId: 'miss-2', idempotencyKey: 'key-miss-2',
  }), { code: 'COORDINATE_ALREADY_USED' });

  const pending = hitAttempt(makeGame()).state;
  const confirmed = judgePendingAnswer(pending, { teacherId: 'teacher-1', attemptId: 'attempt-1', verdict: 'correct' }).state;
  assert.throws(() => prepareShot(confirmed, {
    teamId: 'A', rowNo: 1, colNo: 1, attemptId: 'attempt-2', idempotencyKey: 'key-2',
  }), { code: 'COORDINATE_ALREADY_USED' });
});

test('one request cannot be processed twice by idempotency key', () => {
  const game = makeGame();
  const first = prepareShot(game, {
    teamId: 'A', rowNo: 10, colNo: 5, attemptId: 'miss-1', idempotencyKey: 'same-key',
  }).state;
  first.activeTeamId = 'A';
  assert.throws(() => prepareShot(first, {
    teamId: 'A', rowNo: 9, colNo: 5, attemptId: 'miss-2', idempotencyKey: 'same-key',
  }), { code: 'DUPLICATE_REQUEST' });
});

test('the game ends when all cells of the defending fleet are confirmed', () => {
  const singleShip = [{ id: 'last-ship', length: 1, orientation: 'horizontal', startRow: 1, startCol: 1 }];
  const game = makeGame({ targetFleet: singleShip });
  const pending = hitAttempt(game).state;
  const result = judgePendingAnswer(pending, { teacherId: 'teacher-1', attemptId: 'attempt-1', verdict: 'correct' });
  assert.equal(result.state.phase, 'finished');
  assert.equal(result.state.winnerTeamId, 'A');
  assert.equal(result.event.type, 'fleet_destroyed');
});

test('only the teacher can pause or resume a game', () => {
  const game = makeGame();
  assert.throws(() => setGamePaused(game, { actorRole: 'team', paused: true }), { code: 'FORBIDDEN' });
  assert.equal(setGamePaused(game, { actorRole: 'teacher', paused: true }).isPaused, true);
  assert.equal(setGamePaused({ ...game, isPaused: true }, { actorRole: 'teacher', paused: false }).isPaused, false);
});

test('team snapshot includes own fleet but never the opponent fleet or answer key', () => {
  const game = makeGame();
  const snapshot = createRoleSnapshot(game, { role: 'team', teamId: 'A' });
  assert.equal(snapshot.ownFleet.length, 10);
  assert.equal('opponentFleet' in snapshot, false);
  assert.equal(JSON.stringify(snapshot).includes('answer_key'), false);
  assert.equal(JSON.stringify(snapshot).includes('Стереометры'), true);
});

test('teacher snapshot can see the pending attempt but client team snapshot does not disclose pending question to opponent', () => {
  const pending = hitAttempt(makeGame()).state;
  const teamB = createRoleSnapshot(pending, { role: 'team', teamId: 'B' });
  const teacher = createRoleSnapshot(pending, { role: 'teacher' });
  assert.equal('pendingAttempt' in teamB, false);
  assert.equal(teacher.pendingAttempt.questionId, 16);
});

test('invalid turn, coordinate, pause, and verdict are rejected', () => {
  const game = makeGame();
  assert.throws(() => prepareShot(game, { teamId: 'B', rowNo: 1, colNo: 1, attemptId: 'x', idempotencyKey: 'x' }), { code: 'NOT_YOUR_TURN' });
  assert.throws(() => prepareShot(game, { teamId: 'A', rowNo: 0, colNo: 1, attemptId: 'x', idempotencyKey: 'x' }), { code: 'INVALID_COORDINATE' });
  const pending = hitAttempt(game).state;
  assert.throws(() => judgePendingAnswer(pending, { attemptId: 'attempt-1', verdict: 'maybe' }), { code: 'INVALID_VERDICT' });
});


test('defending team snapshot hides pending and failed incoming attempts', () => {
  const game = makeGame();
  game.attempts = [
    { id: 'p', attackingTeamId: 'A', defendingTeamId: 'B', rowNo: 1, colNo: 1, result: 'pending', questionId: 16 },
    { id: 'w', attackingTeamId: 'A', defendingTeamId: 'B', rowNo: 1, colNo: 2, result: 'wrong_answer', questionId: 19 },
    { id: 'n', attackingTeamId: 'A', defendingTeamId: 'B', rowNo: 1, colNo: 3, result: 'no_answer', questionId: 20 },
    { id: 'm', attackingTeamId: 'A', defendingTeamId: 'B', rowNo: 1, colNo: 4, result: 'miss', questionId: null },
    { id: 'h', attackingTeamId: 'A', defendingTeamId: 'B', rowNo: 1, colNo: 5, result: 'confirmed_hit', questionId: 21 },
  ];
  const snapshot = createRoleSnapshot(game, { role: 'team', teamId: 'B' });
  assert.deepEqual(snapshot.opponentShots, [
    { rowNo: 1, colNo: 4, result: 'miss' },
    { rowNo: 1, colNo: 5, result: 'confirmed_hit' },
  ]);
});

test('a completed three-cell ship is counted exactly once', () => {
  const targetFleet = structuredClone(fleet);
  const game = makeGame({ targetFleet });
  game.attempts = [
    { id: 'hit-1', attackingTeamId: 'A', defendingTeamId: 'B', rowNo: 3, colNo: 1, result: 'confirmed_hit', questionId: 1, idempotencyKey: 'prior-1' },
    { id: 'hit-2', attackingTeamId: 'A', defendingTeamId: 'B', rowNo: 3, colNo: 2, result: 'confirmed_hit', questionId: 2, idempotencyKey: 'prior-2' },
  ];
  const pending = prepareShot(game, {
    teamId: 'A', rowNo: 3, colNo: 3, attemptId: 'last-cell', idempotencyKey: 'last-key',
    questionIds: [3, 4], random: () => 0,
  }).state;
  const result = judgePendingAnswer(pending, { teacherId: 'teacher-1', attemptId: 'last-cell', verdict: 'correct' });
  assert.equal(result.event.shipDestroyed, true);
  assert.equal(result.state.teams[1].destroyedShips, 1);
  assert.equal(result.state.phase, 'active');
});

test('fleet validation rejects repeated ship identifiers', () => {
  const invalid = structuredClone(fleet);
  invalid[1].id = invalid[0].id;
  const result = validateFleetPlacement(invalid);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => error.code === 'DUPLICATE_SHIP_ID'));
});
