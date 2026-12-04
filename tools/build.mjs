// Full build: encrypts one bundle per student into dist/ (new deploy salt,
// new bundle salts and IVs every time), copies the page, then runs the guard.
// If the guard fails, dist/ is deleted and nothing can be published.
//
// Usage: node tools/build.mjs [--data <dataDir>] [--out <dist>] [--iterations N (tests only)]
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ITERATIONS, TEACHER_TOKEN_LEN, randomBytes, toHex, normalizeId, normalizeToken,
  deriveMaster, locatorOf, encryptBundle, packPayload,
} from '../src/crypto.js';
import { SRC, REPO, dataDir, distDir, assertSeparate, readCsv, readJson, writeJson, fail, argValue } from './lib.mjs';
import { guard, ALLOWED_PAGE_FILES } from './guard.mjs';

const PAD_STEP = 64 * 1024;
const KINDS = ['activity', 'quiz', 'assignment', 'lab', 'midterm', 'project', 'final'];
const STATUSES = ['completed', 'graded', 'excused', 'not_submitted', 'pending'];

export function loadData(data) {
  const need = (f) => { const p = path.join(data, f); if (!fs.existsSync(p)) fail(`Missing ${p}`); return p; };
  const roster = readCsv(need('roster.csv')).map((r) => ({ id: normalizeId(r.id), name: r.name, lab: r.lab }));
  for (const r of roster) if (!r.id) fail('roster.csv has an invalid student ID');
  if (new Set(roster.map((r) => r.id)).size !== roster.length) fail('roster.csv has duplicate IDs');

  const tokenRows = readCsv(need('tokens.csv'));
  const tokens = new Map();
  for (const t of tokenRows) {
    const id = normalizeId(t.id), tok = normalizeToken(t.token);
    if (!id || !tok) fail(`tokens.csv: bad row for ${t.id}`);
    tokens.set(id, tok);
  }
  const missing = roster.filter((r) => !tokens.has(r.id));
  if (missing.length) fail(`${missing.length} students have no access code. Run: node tools/tokens.mjs`);

  // The instructor's own login (optional): teacher.csv with id, token, name, nameAr.
  let teacher = null;
  const tfile = path.join(data, 'teacher.csv');
  if (fs.existsSync(tfile)) {
    const row = readCsv(tfile)[0] ?? {};
    const id = normalizeId(row.id), token = normalizeToken(row.token);
    if (!id || !token || token.length !== TEACHER_TOKEN_LEN) fail('teacher.csv: needs an id (digits) and a 24-character code. Run: node tools/teacher-code.mjs');
    if (roster.some((r) => r.id === id)) fail('teacher.csv: the instructor ID is also a student ID');
    teacher = { id, token, name: row.name || 'Instructor', nameAr: row.nameAr || row.name || 'المدرّس' };
  }

  const catalog = readJson(need('items.json'));
  const results = new Map();
  for (const item of catalog.items) {
    if (!KINDS.includes(item.kind)) fail(`items.json: unknown kind "${item.kind}" for ${item.id}`);
    // Optional deadline: ISO 8601 date and time with a time zone, e.g. 2026-12-05T23:59:00+03:00.
    if (item.due != null && !validDue(item.due)) fail(`items.json: ${item.id} has an invalid "due" ${JSON.stringify(item.due)}. Use an ISO 8601 date and time with a time zone, e.g. 2026-12-05T23:59:00+03:00`);
    if (item.state !== 'published') continue;
    const file = path.join(data, item.results ?? `results/${item.id}.json`);
    if (!fs.existsSync(file)) fail(`${item.id} is published but ${file} is missing`);
    const r = readJson(file);
    if (r.approved !== true) fail(`${item.id}: results are not approved yet (set "approved": true after review). Nothing was built.`);
    for (const [id, rec] of Object.entries(r.students)) {
      if (!roster.some((s) => s.id === id)) fail(`${item.id}: result for ${id}, who is not in roster.csv`);
      if (!STATUSES.includes(rec.status)) fail(`${item.id}/${id}: unknown status "${rec.status}"`);
      if (rec.status === 'graded' && typeof rec.score !== 'number') fail(`${item.id}/${id}: graded without a score`);
      // A pending result is held back: it must carry nothing but its status.
      if (rec.status === 'pending' && Object.keys(rec).some((k) => k !== 'status')) fail(`${item.id}/${id}: a pending result may hold only "status" (found ${Object.keys(rec).filter((k) => k !== 'status').join(', ')})`);
      for (const p of rec.pages ?? []) if (!fs.existsSync(path.join(data, p))) fail(`${item.id}/${id}: page image missing: ${p}`);
      if (rec.award !== undefined) {
        const a = rec.award;
        if (rec.status !== 'graded') fail(`${item.id}/${id}: an award needs a graded result`);
        if (!a || !AWARD_LEVELS.includes(a.level)) fail(`${item.id}/${id}: award level must be ${AWARD_LEVELS.join(' or ')} (found ${JSON.stringify(a?.level)})`);
        for (const k of ['titleEn', 'titleAr']) if (typeof a[k] !== 'string' || !a[k].trim()) fail(`${item.id}/${id}: award ${k} is missing`);
        for (const k of ['seal', 'certificate']) {
          if (typeof a[k] !== 'string' || !fs.existsSync(path.join(data, a[k]))) fail(`${item.id}/${id}: award ${k} file missing: ${a[k]}`);
          mimeOf(a[k]);
        }
      }
    }
    results.set(item.id, r.students);
  }
  return { roster, tokens, catalog, results, teacher };
}

const round2 = (x) => Math.round(x * 100) / 100;

// The instructor's bundle: every student's marks (no feedback, no images) and
// the key that opens that student's own bundle, so the instructor sees each
// page exactly as the student does. It is padded like every other bundle.
export function teacherView({ roster, catalog, teacher }, prepared, masters, built) {
  return {
    schema: 1, role: 'teacher', built, course: catalog.course,
    teacher: { id: teacher.id, name: teacher.name, nameAr: teacher.nameAr },
    categories: (catalog.categories ?? []).map((c) => ({ key: c.key, label: c.label, weight: c.weight })),
    items: catalog.items.map((i) => ({
      id: i.id, kind: i.kind, category: i.category ?? null, title: i.title, module: i.module ?? null,
      date: i.date ?? null, graded: !!i.graded, max: i.max ?? null, weight: i.weight ?? null, state: i.state, due: i.due ?? null,
    })),
    students: prepared.map(({ s, view }) => ({
      id: s.id, name: s.name, lab: s.lab, master: toHex(masters.get(s.id)),
      items: view.items.map((i) => ({ id: i.id, status: i.status, score: i.score ?? null, scaled: i.scaled ?? null, award: i.award?.level ?? null })),
      categories: view.categories,
    })),
  };
}

// Image type from the file name; the bundle keeps it so the page can show and download the file.
const MIME = { '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png' };
function mimeOf(p) {
  const type = MIME[path.extname(p).toLowerCase()];
  if (!type) fail(`Unsupported image type: ${p}`);
  return type;
}
const AWARD_LEVELS = ['excellence', 'distinction'];
const DUE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
export function validDue(v) { return typeof v === 'string' && DUE_RE.test(v) && !Number.isNaN(Date.parse(v)); }

// Everything ONE student may see — and nothing about anyone else.
export function studentView(data, { roster, catalog, results }, student, built) {
  const blobs = [];
  const items = catalog.items.map((item) => {
    const base = {
      id: item.id, kind: item.kind, category: item.category ?? null, title: item.title,
      module: item.module ?? null, date: item.date ?? null, graded: !!item.graded,
      max: item.max ?? null, weight: item.weight ?? null, state: item.state, due: item.due ?? null,
    };
    if (item.state !== 'published') return { ...base, status: item.state === 'marking' ? 'marking' : 'upcoming' };
    const rec = results.get(item.id)[student.id];
    // No record yet while the item is still open: "not submitted yet", which counts in no category.
    // Rebuilding after the deadline turns it into not_submitted as usual.
    if (!rec) return { ...base, status: item.due && Date.parse(built) < Date.parse(item.due) ? 'open' : 'not_submitted' };
    // Held back by the instructor: no score, feedback or pages reach the bundle,
    // and it counts in no category (not done, not missed, not excused).
    if (rec.status === 'pending') return { ...base, status: 'pending', score: null, scaled: null, feedback: null, pages: [] };
    const addBlob = (p) => {
      blobs.push({ type: mimeOf(p), bytes: new Uint8Array(fs.readFileSync(path.join(data, p))) });
      return blobs.length - 1;
    };
    const pages = (rec.pages ?? []).map(addBlob);
    const scaled = rec.status === 'graded' && item.max && item.weight ? round2((rec.score / item.max) * item.weight) : null;
    const view = {
      ...base, status: rec.status, score: rec.status === 'graded' ? rec.score : null, scaled,
      feedback: rec.feedback ?? null, pages,
    };
    // Only students given a certificate get the seal and the certificate image.
    if (rec.award) {
      const a = rec.award;
      view.award = { level: a.level, titleEn: a.titleEn, titleAr: a.titleAr, seal: addBlob(a.seal), certificate: addBlob(a.certificate) };
    }
    return view;
  });
  const categories = (catalog.categories ?? []).map((c) => {
    const counted = items.filter((i) => i.category === c.key && i.status === 'graded' && i.scaled !== null);
    const excused = items.filter((i) => i.category === c.key && i.status === 'excused');
    const missed = items.filter((i) => i.category === c.key && i.status === 'not_submitted' && i.graded && i.weight);
    return {
      key: c.key, label: c.label, weight: c.weight,
      earned: round2(counted.reduce((s, i) => s + i.scaled, 0)),
      outOf: round2([...counted, ...missed].reduce((s, i) => s + i.weight, 0)),
      recorded: counted.length + missed.length + excused.length,
    };
  });
  const view = {
    schema: 1, built, course: catalog.course,
    student: { id: student.id, name: student.name, lab: student.lab },
    categories, items,
  };
  return { view, blobs };
}

function copyPage(dist) {
  fs.mkdirSync(path.join(dist, 'bundles'), { recursive: true });
  for (const rel of ALLOWED_PAGE_FILES) {
    const from = path.join(SRC, rel);
    if (!fs.existsSync(from)) continue;
    fs.mkdirSync(path.dirname(path.join(dist, rel)), { recursive: true });
    fs.copyFileSync(from, path.join(dist, rel));
  }
  fs.writeFileSync(path.join(dist, '.nojekyll'), '');
  fs.writeFileSync(path.join(dist, 'robots.txt'), 'User-agent: *\nDisallow: /\n');
}

function looksLikeBuild(dir) {
  const walk = (d, b = d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(d, e.name), b) : [path.relative(b, path.join(d, e.name)).split(path.sep).join('/')]);
  const files = walk(dir);
  return files.length === 0 || files.every((f) => ALLOWED_PAGE_FILES.has(f) || /^bundles\/[0-9a-f]{64}\.bin$/.test(f));
}

export function cleanDist(dist) {
  const rel = path.relative(REPO, dist);
  const insideRepo = rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  if (fs.existsSync(dist)) {
    // Outside the repo we only ever delete a folder that looks like a previous build.
    if (!insideRepo && !looksLikeBuild(dist)) fail(`Refusing to empty ${dist}: it is outside the repository and is not a previous build.`);
    fs.rmSync(dist, { recursive: true, force: true });
  }
}

export async function build({ data, dist, iterations = ITERATIONS, log = console.log, now = new Date() }) {
  assertSeparate(data, dist);
  const loaded = loadData(data);
  const built = new Date(now).toISOString();
  const deploySalt = randomBytes(16);

  const prepared = loaded.roster.map((s) => ({ s, ...studentView(data, loaded, s, built) }));
  const masters = new Map();
  for (const p of prepared) masters.set(p.s.id, await deriveMaster(p.s.id, loaded.tokens.get(p.s.id), deploySalt, iterations));
  const tview = loaded.teacher ? teacherView(loaded, prepared, masters, built) : null;
  const longest = Math.max(...prepared.map((p) => packPayload(p.view, p.blobs).length), tview ? packPayload(tview, []).length : 0);
  const padTo = Math.ceil((longest + 1) / PAD_STEP) * PAD_STEP;

  cleanDist(dist);
  copyPage(dist);
  const locators = {};
  let n = 0;
  for (const p of prepared) {
    const master = masters.get(p.s.id);
    const loc = await locatorOf(master);
    const bundle = await encryptBundle(master, loc, packPayload(p.view, p.blobs, padTo));
    fs.writeFileSync(path.join(dist, 'bundles', loc + '.bin'), bundle);
    locators[p.s.id] = loc;
    if (++n % 10 === 0) log(`  encrypted ${n}/${prepared.length}`);
  }
  let teacherLocator = null;
  if (tview) {
    const tm = await deriveMaster(loaded.teacher.id, loaded.teacher.token, deploySalt, iterations);
    teacherLocator = await locatorOf(tm);
    fs.writeFileSync(path.join(dist, 'bundles', teacherLocator + '.bin'), await encryptBundle(tm, teacherLocator, packPayload(tview, [], padTo)));
  }
  const bundleSize = padTo + 33 + 16;
  writeJson(path.join(dist, 'meta.json'), { schema: 1, deploySalt: toHex(deploySalt), iterations, built, bundleSize });

  const problems = guard(dist, loaded.roster, { minIterations: Math.min(iterations, ITERATIONS) });
  if (problems.length) {
    fs.rmSync(dist, { recursive: true, force: true });
    fail('Guard failed — output deleted:\n  - ' + problems.join('\n  - '));
  }
  writeJson(path.join(data, 'deploy-state.json'), {
    built, deploySalt: toHex(deploySalt), iterations, padTo, bundleSize, locators, teacherLocator,
  });
  log(`Built ${prepared.length} bundles${tview ? ' and the instructor\'s bundle' : ''} of ${(bundleSize / 1024).toFixed(0)} KB each into ${dist}. Guard passed.`);
  return { locators, deploySalt, padTo, teacherLocator };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const it = argValue('--iterations');
  await build({ data: dataDir(), dist: distDir(), iterations: it ? Number(it) : ITERATIONS });
}
