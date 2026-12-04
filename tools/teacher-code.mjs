// Creates the instructor's login: teacher.csv in the data folder with an ID and
// a 24-character code. The code is written to the file only, never printed.
// The instructor's page shows every student's marks and opens every student's
// page, so keep teacher.csv as private as tokens.csv.
//
// Usage: node tools/teacher-code.mjs [--id 410100] [--name "Dr. ..."] [--name-ar "د. ..."] [--new]
//   --new  replaces an existing code (the old one stops working after the next build and publish)
import fs from 'node:fs';
import path from 'node:path';
import { generateToken, formatToken, normalizeId, TEACHER_TOKEN_LEN } from '../src/crypto.js';
import { dataDir, readCsv, writeCsv, fail, argValue, today } from './lib.mjs';

const data = dataDir();
const file = path.join(data, 'teacher.csv');
const old = fs.existsSync(file) ? readCsv(file)[0] : null;
if (old && !process.argv.includes('--new')) fail(`${file} already exists. Use --new to replace the code.`);
const id = normalizeId(argValue('--id') ?? old?.id ?? '410100');
if (!id) fail('The instructor ID must be 6 to 12 digits.');
const roster = readCsv(path.join(data, 'roster.csv'));
if (roster.some((r) => normalizeId(r.id) === id)) fail(`${id} is a student ID; choose another.`);
const row = {
  id, token: formatToken(generateToken(TEACHER_TOKEN_LEN)), issued: today(),
  name: argValue('--name') ?? old?.name ?? 'Instructor', nameAr: argValue('--name-ar') ?? old?.nameAr ?? 'المدرّس',
};
writeCsv(file, [row], ['id', 'token', 'issued', 'name', 'nameAr']);
console.log(`Instructor login saved in ${file} (ID ${id}). Open the file to read the code. Run a full build and publish for it to work.`);
