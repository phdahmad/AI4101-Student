// node --test tests/   — security and correctness tests (fake data only).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  ALPHABET, TOKEN_LEN, generateToken, normalizeToken, normalizeId, fromHex,
  deriveMaster, locatorOf, decryptBundle, unpackPayload,
} from '../src/crypto.js';
import { build, loadData, studentView } from '../tools/build.mjs';
import { guard } from '../tools/guard.mjs';
import { readCsv } from '../tools/lib.mjs';
import { makeData, FAKE } from './fixture.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IT = 1000; // fast iterations for unit tests only; the page refuses anything below 600,000
const quiet = () => {};

// What the page does, step for step.
async function login(dist, id, code) {
  const meta = JSON.parse(fs.readFileSync(path.join(dist, 'meta.json'), 'utf8'));
  const nid = normalizeId(id), tok = normalizeToken(code);
  if (!nid || !tok) return null;
  const master = await deriveMaster(nid, tok, fromHex(meta.deploySalt), meta.iterations);
  const loc = await locatorOf(master);
  const file = path.join(dist, 'bundles', loc + '.bin');
  if (!fs.existsSync(file)) return null;
  try { return unpackPayload(await decryptBundle(master, loc, fs.readFileSync(file))); } catch { return null; }
}
const tokensOf = (data) => Object.fromEntries(readCsv(path.join(data, 'tokens.csv')).map((r) => [r.id, r.token]));
const run = (args) => spawnSync(process.execPath, args, { cwd: REPO, encoding: 'utf8' });

test('access codes: 12 characters, no ambiguous characters, unbiased alphabet', () => {
  for (const bad of ['0', 'O', '1', 'I', 'L']) assert.ok(!ALPHABET.includes(bad));
  const seen = new Set();
  for (let i = 0; i < 2000; i++) {
    const t = generateToken();
    assert.equal(t.length, TOKEN_LEN);
    assert.match(t, /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{12}$/);
    seen.add(t);
  }
  assert.equal(seen.size, 2000);
  assert.equal(normalizeToken('k7qm-4xrt 9hzp'), 'K7QM4XRT9HZP');
  assert.equal(normalizeToken('K7QM-4XRT-9HZ0'), null);       // 0 is not allowed
  assert.equal(normalizeId('٤٤٥٠٠١٧٣٤'), '445001734');          // Arabic-keyboard digits
});

test('each student sees only their own data', async () => {
  const { data, dist } = makeData();
  await build({ data, dist, iterations: IT, log: quiet });
  const tokens = tokensOf(data);
  assert.equal(fs.readdirSync(path.join(dist, 'bundles')).length, FAKE.length);
  for (const s of FAKE) {
    const r = await login(dist, s.id, tokens[s.id]);
    assert.ok(r, `${s.id} could not log in`);
    assert.equal(r.data.student.id, s.id);
    assert.equal(r.data.student.name, s.name);
    const text = JSON.stringify(r.data);
    for (const o of FAKE.filter((x) => x.id !== s.id)) {
      assert.ok(!text.includes(o.id), `${s.id} bundle contains another student's ID`);
      assert.ok(!text.includes(o.name), `${s.id} bundle contains another student's name`);
    }
  }
  const a = await login(dist, FAKE[0].id, tokens[FAKE[0].id]);
  assert.ok(JSON.stringify(a.data).includes('SECRET-FEEDBACK-A'));
  assert.ok(!JSON.stringify(a.data).includes('SECRET-FEEDBACK-B'));
  assert.equal(a.blobs.length, 2);                                   // own two pages only
  const q1 = a.data.items.find((i) => i.id === 'Q1');
  assert.equal(q1.scaled, 1.88);                                     // 12/16 × 2.5
  const c = await login(dist, FAKE[2].id, tokens[FAKE[2].id]);
  assert.equal(c.data.items.find((i) => i.id === 'M1-ACT1').status, 'not_submitted');
  assert.equal(c.blobs.length, 0);
});

test('wrong code, wrong ID, or another student\'s code is refused', async () => {
  const { data, dist } = makeData();
  await build({ data, dist, iterations: IT, log: quiet });
  const t = tokensOf(data);
  const [a, b] = FAKE;
  assert.equal(await login(dist, a.id, 'AAAA-BBBB-CCCC'), null);     // wrong code
  assert.equal(await login(dist, '900000999', t[a.id]), null);       // wrong ID, right code
  assert.equal(await login(dist, a.id, t[b.id]), null);              // someone else's code
  assert.equal(await login(dist, b.id, t[a.id]), null);
  const flipped = t[a.id].slice(0, -1) + (t[a.id].endsWith('Z') ? 'Y' : 'Z');
  assert.equal(await login(dist, a.id, flipped), null);              // one character off
});

test('a tampered bundle does not decrypt', async () => {
  const { data, dist } = makeData();
  await build({ data, dist, iterations: IT, log: quiet });
  const t = tokensOf(data);
  const meta = JSON.parse(fs.readFileSync(path.join(dist, 'meta.json'), 'utf8'));
  const master = await deriveMaster(FAKE[0].id, normalizeToken(t[FAKE[0].id]), fromHex(meta.deploySalt), IT);
  const loc = await locatorOf(master);
  const buf = fs.readFileSync(path.join(dist, 'bundles', loc + '.bin'));
  buf[500] ^= 1;
  await assert.rejects(decryptBundle(master, loc, buf));
});

test('all bundles have the same size, and the output holds no plaintext', async () => {
  const { data, dist } = makeData();
  await build({ data, dist, iterations: IT, log: quiet });
  const sizes = new Set(fs.readdirSync(path.join(dist, 'bundles')).map((f) => fs.statSync(path.join(dist, 'bundles', f)).size));
  assert.equal(sizes.size, 1);
  assert.deepEqual(guard(dist, FAKE, { minIterations: IT }), []);
  for (const f of fs.readdirSync(dist, { recursive: true })) {
    const p = path.join(dist, f);
    if (fs.statSync(p).isDirectory()) continue;
    const s = fs.readFileSync(p).toString('latin1');
    assert.ok(!s.includes('SECRET-FEEDBACK'), `${f} contains plaintext feedback`);
    assert.ok(!s.includes('RIFF'), `${f} contains an unencrypted image`);
  }
});

test('guard rejects any unencrypted file in the publish folder', async () => {
  const { data, dist } = makeData();
  await build({ data, dist, iterations: IT, log: quiet });
  const check = (label, mutate, undo) => {
    mutate();
    const p = guard(dist, FAKE, { minIterations: IT });
    assert.ok(p.length > 0, `guard missed: ${label}`);
    undo();
    assert.deepEqual(guard(dist, FAKE, { minIterations: IT }), [], `guard not clean after undo: ${label}`);
  };
  const f = (rel) => path.join(dist, rel);
  check('a JSON data file', () => fs.writeFileSync(f('grades.json'), '{}'), () => fs.rmSync(f('grades.json')));
  check('a scanned image', () => fs.copyFileSync(path.join(data, 'batches/M1-ACT1/web', FAKE[0].id + '_p1.webp'), f('bundles/page.webp')), () => fs.rmSync(f('bundles/page.webp')));
  check('a CSV', () => fs.writeFileSync(f('tokens.csv'), 'id,token'), () => fs.rmSync(f('tokens.csv')));
  check('a plaintext .bin with a bundle name', () => fs.writeFileSync(f('bundles/' + 'a'.repeat(64) + '.bin'), 'A41B' + 'x'.repeat(5000)), () => fs.rmSync(f('bundles/' + 'a'.repeat(64) + '.bin')));
  const html = fs.readFileSync(f('index.html'));
  check('a student ID inside the page', () => fs.appendFileSync(f('index.html'), FAKE[1].id), () => fs.writeFileSync(f('index.html'), html));
  check('a student name inside the page', () => fs.appendFileSync(f('index.html'), FAKE[1].name), () => fs.writeFileSync(f('index.html'), html));
  const meta = fs.readFileSync(f('meta.json'));
  check('weak iterations in meta.json', () => fs.writeFileSync(f('meta.json'), JSON.stringify({ ...JSON.parse(meta), iterations: 10 })), () => fs.writeFileSync(f('meta.json'), meta));
  assert.ok(guard(dist, FAKE).length > 0, 'production guard must refuse a test build with low iterations');
});

test('build refuses unapproved results and refuses a data folder inside the repository', () => {
  const { data, dist } = makeData({ approved: false });
  let r = run(['tools/build.mjs', '--data', data, '--out', dist, '--iterations', String(IT)]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /not approved/);
  assert.ok(!fs.existsSync(path.join(dist, 'bundles')));
  r = run(['tools/build.mjs', '--data', path.join(REPO, 'tests'), '--out', dist, '--iterations', String(IT)]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /inside the repository/);
});

test('every build uses a new salt, new bundle names and new ciphertext', async () => {
  const { data, dist } = makeData();
  await build({ data, dist, iterations: IT, log: quiet });
  const m1 = JSON.parse(fs.readFileSync(path.join(dist, 'meta.json'))); const n1 = fs.readdirSync(path.join(dist, 'bundles')).sort();
  await build({ data, dist, iterations: IT, log: quiet });
  const m2 = JSON.parse(fs.readFileSync(path.join(dist, 'meta.json'))); const n2 = fs.readdirSync(path.join(dist, 'bundles')).sort();
  assert.notEqual(m1.deploySalt, m2.deploySalt);
  assert.equal(n1.filter((x) => n2.includes(x)).length, 0);
  const t = tokensOf(data);
  for (const s of FAKE) assert.ok(await login(dist, s.id, t[s.id]), 'codes keep working across builds');
});

test('re-issuing one code re-encrypts only that student', async () => {
  const { data, dist } = makeData();
  await build({ data, dist, iterations: IT, log: quiet });
  const before = tokensOf(data);
  const snap = Object.fromEntries(fs.readdirSync(path.join(dist, 'bundles')).map((f) => [f, fs.readFileSync(path.join(dist, 'bundles', f))]));
  const r = run(['tools/reissue.mjs', '--id', FAKE[0].id, '--data', data, '--out', dist]);
  assert.equal(r.status, 0, r.stderr);
  const after = tokensOf(data);
  assert.notEqual(after[FAKE[0].id], before[FAKE[0].id]);
  assert.equal(await login(dist, FAKE[0].id, before[FAKE[0].id]), null, 'old code must stop working');
  assert.ok(await login(dist, FAKE[0].id, after[FAKE[0].id]), 'new code must work');
  for (const s of FAKE.slice(1)) {
    assert.equal(after[s.id], before[s.id]);
    assert.ok(await login(dist, s.id, after[s.id]));
  }
  const now = fs.readdirSync(path.join(dist, 'bundles'));
  const unchanged = now.filter((f) => snap[f] && snap[f].equals(fs.readFileSync(path.join(dist, 'bundles', f))));
  assert.equal(unchanged.length, FAKE.length - 1, 'other bundles must be byte-for-byte unchanged');
  assert.equal(now.length, FAKE.length, 'old bundle must be deleted');
  const log = readCsv(path.join(data, 'tokens_log.csv'));
  assert.ok(log.some((l) => l.id === FAKE[0].id && l.action === 'reissued'));
});

test('a pending result reveals no score, feedback or pages, and counts in no category', async () => {
  const { data, dist } = makeData();
  const items = JSON.parse(fs.readFileSync(path.join(data, 'items.json'), 'utf8'));
  items.items.push({ id: 'MT', kind: 'midterm', category: 'midterm', title: 'Midterm Exam', module: null, date: '2026-11-15', graded: true, max: 40, weight: 20, state: 'published', results: 'results/MT.json' });
  fs.writeFileSync(path.join(data, 'items.json'), JSON.stringify(items));
  fs.mkdirSync(path.join(data, 'batches', 'MT', 'web'), { recursive: true });
  fs.copyFileSync(path.join(data, 'batches', 'M1-ACT1', 'web', `${FAKE[0].id}_p1.webp`), path.join(data, 'batches', 'MT', 'web', `${FAKE[0].id}_p1.webp`));
  const mt = {
    item: 'MT', approved: true,
    students: {
      [FAKE[0].id]: { status: 'graded', score: 40, feedback: { summary: 'SECRET-MT-A', points: [] }, pages: [`batches/MT/web/${FAKE[0].id}_p1.webp`] },
      [FAKE[1].id]: { status: 'pending' },
    },
  };
  fs.writeFileSync(path.join(data, 'results', 'MT.json'), JSON.stringify(mt));
  await build({ data, dist, iterations: IT, log: quiet });
  const tokens = tokensOf(data);

  const a = await login(dist, FAKE[0].id, tokens[FAKE[0].id]);
  const amt = a.data.items.find((i) => i.id === 'MT');
  assert.equal(amt.status, 'graded');
  assert.equal(amt.scaled, 20);                                              // 40/40 × 20
  assert.deepEqual(a.data.categories.find((c) => c.key === 'midterm'), { key: 'midterm', label: 'Midterm exam', weight: 20, earned: 20, outOf: 20, recorded: 1 });

  const b = await login(dist, FAKE[1].id, tokens[FAKE[1].id]);
  const bmt = b.data.items.find((i) => i.id === 'MT');
  assert.equal(bmt.status, 'pending');
  assert.equal(bmt.score, null);
  assert.equal(bmt.scaled, null);
  assert.equal(bmt.feedback, null);
  assert.deepEqual(bmt.pages, []);
  assert.equal(b.blobs.length, 1);                                           // only the M1-ACT1 page
  assert.ok(!JSON.stringify(b.data).includes('SECRET-MT'));
  assert.deepEqual(b.data.categories.find((c) => c.key === 'midterm'), { key: 'midterm', label: 'Midterm exam', weight: 20, earned: 0, outOf: 0, recorded: 0 });

  // A pending record that still carries a score is a data mistake: the build stops.
  mt.students[FAKE[1].id] = { status: 'pending', score: 31 };
  fs.writeFileSync(path.join(data, 'results', 'MT.json'), JSON.stringify(mt));
  const r = run(['tools/build.mjs', '--data', data, '--out', dist + '-2', '--iterations', String(IT)]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /pending result may hold only "status"/);
});

test('a certificate reaches only the student who was given one, with its own image types', async () => {
  const { data, dist } = makeData();
  const items = JSON.parse(fs.readFileSync(path.join(data, 'items.json'), 'utf8'));
  items.items.push({ id: 'MT', kind: 'midterm', category: 'midterm', title: 'Midterm Exam', graded: true, max: 40, weight: 20, state: 'published', results: 'results/MT.json' });
  fs.writeFileSync(path.join(data, 'items.json'), JSON.stringify(items));
  const certs = path.join(data, 'batches', 'MT', 'certs');
  fs.mkdirSync(certs, { recursive: true });
  fs.copyFileSync(path.join(data, 'batches', 'M1-ACT1', 'web', `${FAKE[0].id}_p1.webp`), path.join(certs, 'seal_gold.webp'));
  fs.writeFileSync(path.join(certs, `${FAKE[0].id}_certificate.jpg`), Buffer.from('FAKE-JPEG-CERTIFICATE-A'));
  const award = {
    level: 'excellence', titleEn: 'Certificate of Excellence', titleAr: 'شهادة تميّز',
    seal: 'batches/MT/certs/seal_gold.webp', certificate: `batches/MT/certs/${FAKE[0].id}_certificate.jpg`,
  };
  const mt = {
    item: 'MT', approved: true,
    students: {
      [FAKE[0].id]: { status: 'graded', score: 40, feedback: { summary: 'Full marks.' }, award },
      [FAKE[1].id]: { status: 'graded', score: 20, feedback: { summary: 'Keep going.' } },
    },
  };
  const writeMt = () => fs.writeFileSync(path.join(data, 'results', 'MT.json'), JSON.stringify(mt));
  writeMt();
  await build({ data, dist, iterations: IT, log: quiet });
  const tokens = tokensOf(data);

  const a = await login(dist, FAKE[0].id, tokens[FAKE[0].id]);
  const amt = a.data.items.find((i) => i.id === 'MT');
  assert.equal(amt.award.level, 'excellence');
  assert.equal(amt.award.titleAr, 'شهادة تميّز');
  assert.equal(a.blobs.length, 2 + 2);                                       // two M1-ACT1 pages + seal + certificate
  assert.equal(a.blobs[amt.award.seal].type, 'image/webp');
  assert.equal(a.blobs[amt.award.certificate].type, 'image/jpeg');
  assert.equal(Buffer.from(a.blobs[amt.award.certificate].bytes).toString(), 'FAKE-JPEG-CERTIFICATE-A');

  const b = await login(dist, FAKE[1].id, tokens[FAKE[1].id]);
  const bmt = b.data.items.find((i) => i.id === 'MT');
  assert.ok(!('award' in bmt));
  assert.equal(b.blobs.length, 1);                                           // only the M1-ACT1 page
  assert.ok(!JSON.stringify(b.data).includes('Certificate'));

  // A wrong level, or a missing file, stops the build.
  const refused = (re) => {
    writeMt();
    const r = run(['tools/build.mjs', '--data', data, '--out', dist + '-x', '--iterations', String(IT)]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr + r.stdout, re);
  };
  mt.students[FAKE[0].id].award = { ...award, level: 'gold' };
  refused(/award level must be excellence or distinction/);
  mt.students[FAKE[0].id].award = { ...award, certificate: 'batches/MT/certs/missing.jpg' };
  refused(/award certificate file missing/);
  mt.students[FAKE[0].id].award = { ...award, seal: 'batches/MT/certs/nope.webp' };
  refused(/award seal file missing/);
});

test('the instructor bundle lists every student and opens each student page, and looks like any other bundle', async () => {
  const { data, dist } = makeData();
  const tcode = generateToken(24);
  fs.writeFileSync(path.join(data, 'teacher.csv'), `id,token,issued,name,nameAr\n410100,${tcode},2026-12-04,Dr. Test,د. تجربة\n`);
  await build({ data, dist, iterations: IT, log: quiet });
  const tokens = tokensOf(data);
  const files = fs.readdirSync(path.join(dist, 'bundles'));
  assert.equal(files.length, FAKE.length + 1);
  assert.equal(new Set(files.map((f) => fs.statSync(path.join(dist, 'bundles', f)).size)).size, 1);  // same size as student bundles

  const tlog = await login(dist, '410100', tcode);
  assert.ok(tlog, 'instructor could not log in');
  assert.equal(tlog.data.role, 'teacher');
  assert.equal(tlog.blobs.length, 0);
  assert.deepEqual(tlog.data.students.map((s) => s.id).sort(), FAKE.map((s) => s.id).sort());
  const a = tlog.data.students.find((s) => s.id === FAKE[0].id);
  assert.equal(a.items.find((i) => i.id === 'Q1').score, 12);
  assert.ok(!JSON.stringify(tlog.data).includes('SECRET-FEEDBACK'));           // marks only, no feedback text

  // Each master opens exactly that student's own bundle.
  const meta = JSON.parse(fs.readFileSync(path.join(dist, 'meta.json'), 'utf8'));
  for (const st of tlog.data.students) {
    const master = fromHex(st.master);
    const loc = await locatorOf(master);
    const r = unpackPayload(await decryptBundle(master, loc, fs.readFileSync(path.join(dist, 'bundles', loc + '.bin'))));
    assert.equal(r.data.student.id, st.id);
    assert.equal(loc, await locatorOf(await deriveMaster(st.id, normalizeToken(tokens[st.id]), fromHex(meta.deploySalt), IT)));
  }
  // A student's own bundle has no other student's key and no instructor data.
  const s = await login(dist, FAKE[0].id, tokens[FAKE[0].id]);
  assert.ok(!('students' in s.data) && s.data.role !== 'teacher');
  // A wrong instructor code, or the instructor code with a student ID, opens nothing.
  assert.equal(await login(dist, '410100', generateToken(24)), null);
  assert.equal(await login(dist, FAKE[0].id, tcode), null);
  // The instructor ID may not be a student ID.
  fs.writeFileSync(path.join(data, 'teacher.csv'), `id,token,issued,name,nameAr\n${FAKE[0].id},${tcode},2026-12-04,X,X\n`);
  const r = run(['tools/build.mjs', '--data', data, '--out', dist + '-t', '--iterations', String(IT)]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /instructor ID is also a student ID/);
});

test('an open quiz with a due date: "not submitted yet" before the deadline, counted after it; completed never counts', async () => {
  const { data, dist } = makeData();
  const quizzes = (v) => v.categories.find((c) => c.key === 'quizzes');
  const view = (loaded, s, built) => studentView(data, loaded, s, built).view;
  const before = '2026-12-04T12:00:00.000Z', after = '2026-12-06T00:00:00.000Z';

  // Baseline without Q2.
  const base = loadData(data);
  const baseQ = Object.fromEntries(FAKE.map((s) => [s.id, quizzes(view(base, s, before))]));

  const items = JSON.parse(fs.readFileSync(path.join(data, 'items.json'), 'utf8'));
  items.items.push({ id: 'Q2', kind: 'quiz', category: 'quizzes', title: 'Quiz 2', module: null, date: '2026-12-05',
    due: '2026-12-05T23:59:00+03:00', graded: true, max: 5, weight: 5, state: 'published', results: 'results/Q2.json' });
  fs.writeFileSync(path.join(data, 'items.json'), JSON.stringify(items));
  fs.writeFileSync(path.join(data, 'results', 'Q2.json'), JSON.stringify({ item: 'Q2', approved: true, students: { [FAKE[1].id]: { status: 'completed' } } }));
  const loaded = loadData(data);

  // Built before the deadline: no record → open; nothing in the quizzes category changes.
  const c0 = view(loaded, FAKE[2], before);
  const q2 = c0.items.find((i) => i.id === 'Q2');
  assert.equal(q2.status, 'open');
  assert.equal(q2.due, '2026-12-05T23:59:00+03:00');
  assert.deepEqual(quizzes(c0), baseQ[FAKE[2].id]);
  assert.deepEqual(quizzes(view(loaded, FAKE[0], before)), baseQ[FAKE[0].id]);

  // Built after the deadline: the same student is not_submitted and Q2 counts in outOf.
  const c1 = view(loaded, FAKE[2], after);
  assert.equal(c1.items.find((i) => i.id === 'Q2').status, 'not_submitted');
  assert.equal(quizzes(c1).outOf, baseQ[FAKE[2].id].outOf + 5);
  assert.equal(quizzes(c1).recorded, baseQ[FAKE[2].id].recorded + 1);

  // A completed (submitted, not yet marked) quiz counts in no category, before or after the deadline.
  for (const when of [before, after]) {
    const b = view(loaded, FAKE[1], when);
    assert.equal(b.items.find((i) => i.id === 'Q2').status, 'completed');
    assert.deepEqual(quizzes(b), baseQ[FAKE[1].id]);
  }

  // The full build carries the same status into the student's bundle and the instructor's.
  await build({ data, dist, iterations: IT, log: quiet, now: before });
  const tokens = tokensOf(data);
  const r = await login(dist, FAKE[2].id, tokens[FAKE[2].id]);
  assert.equal(r.data.items.find((i) => i.id === 'Q2').status, 'open');

  // A due that is not a date and time with a time zone stops the build.
  for (const bad of ['2026-12-05', 'Saturday', '2026-12-05T23:59:00', '2026-13-45T23:59:00+03:00']) {
    items.items.find((i) => i.id === 'Q2').due = bad;
    fs.writeFileSync(path.join(data, 'items.json'), JSON.stringify(items));
    const res = run(['tools/build.mjs', '--data', data, '--out', dist + '-due', '--iterations', String(IT)]);
    assert.notEqual(res.status, 0, bad);
    assert.match(res.stderr + res.stdout, /invalid "due"/);
  }
});
