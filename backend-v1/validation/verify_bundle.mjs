import { readFile } from 'node:fs/promises';

const readJson = async (path) => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'));
const root = new URL('../', import.meta.url);
const master = await readJson('../content/battleship_79_master_bank.json');
const students = await readJson('../content/battleship_79_student_cards.json');
const answers = await readJson('../content/battleship_79_teacher_answer_key.json');
const sql = await readFile(new URL('../supabase/migrations/202612010002_atomic_game_rpcs.sql', import.meta.url), 'utf8');

const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};

assert(master.total_questions === 79, 'Master bank must contain 79 questions.');
assert(master.questions.length === 79, 'Master bank question array must contain 79 entries.');
assert(students.cards.length === 79, 'Student card deck must contain 79 entries.');
assert(answers.answers.length === 79, 'Teacher answer key must contain 79 entries.');

for (let index = 0; index < 79; index += 1) {
  const question = master.questions[index];
  const student = students.cards[index];
  const answer = answers.answers[index];
  const expectedNumber = index + 1;
  assert(question.number === expectedNumber, `Master question number mismatch at index ${index}.`);
  assert(question.id === `q-${String(expectedNumber).padStart(3, '0')}`, `Master question id mismatch at ${expectedNumber}.`);
  assert(student.id === question.id && student.number === expectedNumber && student.question === question.question, `Student card mismatch at ${expectedNumber}.`);
  assert(answer.id === question.id && answer.number === expectedNumber && answer.answer === question.answer, `Teacher key mismatch at ${expectedNumber}.`);
}

const rows = [...sql.matchAll(/^\s*\((\d+), '([^']*)', '([^']*)', null, true\),?$/gm)];
assert(rows.length === 79, `SQL seed must contain 79 rows; found ${rows.length}.`);
for (const match of rows) {
  const number = Number(match[1]);
  const question = master.questions[number - 1];
  assert(question.question === match[2], `SQL prompt mismatch at question ${number}.`);
  assert(question.answer === match[3], `SQL answer mismatch at question ${number}.`);
}

console.log('PASS: 79 sequential cards, student cards and teacher answers match.');
console.log('PASS: SQL seed contains the same 79 prompts and answer keys.');
