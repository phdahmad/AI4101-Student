// AI4101 · My Work — student page. Everything happens in this browser:
// the code + ID unlock one encrypted bundle; nothing is sent anywhere.
import {
  ITERATIONS, normalizeId, normalizeToken, fromHex,
  deriveMaster, locatorOf, decryptBundle, unpackPayload,
} from './crypto.js?v=14';
import { createViewer } from './viewer.js?v=14';
import { t, getLang, applyLang } from './i18n.js?v=14';

const IDLE_MS = 15 * 60 * 1000;
const THEME_KEY = 'ai4101_portal_theme';
const KIND_ORDER = ['activity', 'quiz', 'assignment', 'lab', 'midterm', 'project', 'final'];

const $ = (id) => document.getElementById(id);
const views = { login: $('loginView'), home: $('homeView'), item: $('itemView'), teacher: $('teacherView') };
const viewer = createViewer({ pageOf: (i, n) => t('pageOf', i, n), scannedOf: (i, n) => t('scannedOf', i, n) });
let current = { view: 'login', id: null };
let session = null;   // { data, blobs, urls: Map, preview? }
let teacher = null;   // the instructor's session, kept while a student page is open from it
let idleTimer = null;

// ---------- small DOM helper (text only — never innerHTML with data) ----------
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style') el.style.cssText = v;   // CSSOM, allowed under the page's CSP
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c.nodeType ? c : String(c));
  return el;
}
const svg = (d, cls = 'chev') => {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('class', cls); s.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path'); p.setAttribute('d', d); s.append(p);
  return s;
};
const fmt = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0$/, ''));
// A mark out of a maximum. Arabic reads right to left, so the student's mark comes first on the right: "19.5 من 20".
const outOf = (a, b, cls) => (document.documentElement.lang === 'ar'
  ? h('bdi', { class: cls, dir: 'rtl' }, `${fmt(a)} من ${fmt(b)}`)
  : h('bdi', { class: cls, dir: 'ltr' }, `${fmt(a)} / ${fmt(b)}`));
const fmtDate = (iso) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso ?? '');
  return m ? `${Number(m[3])} ${t('months')[Number(m[2]) - 1]} ${m[1]}` : null;
};
// A deadline, always in Mecca time and Latin digits: "Saturday 5 December 2026, 11:59 pm".
const fmtDue = (iso) => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US-u-nu-latn-ca-gregory', { timeZone: 'Asia/Riyadh', weekday: 'long', year: 'numeric',
    month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true }).formatToParts(d).map((x) => [x.type, x.value]));
  const wd = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'].indexOf(p.weekday);
  return t('dueFmt', { wd: t('weekdays')[wd], d: p.day, m: t('monthsLong')[Number(p.month) - 1], y: p.year, time: `${p.hour}:${p.minute}`, pm: /p/i.test(p.dayPeriod ?? '') });
};
// English course content inside an Arabic page keeps its own direction.
const en = (tag, attrs, ...kids) => h(tag, { ...attrs, dir: 'ltr', lang: 'en' }, ...kids);
// Arabic text that quotes English, names (A, SMSA), options like (b) or
// formulas like f(A) = 4 + 3 = 7: each such run is isolated left-to-right,
// while labels such as "A: 14" isolate only the letter so the number reads
// with the Arabic. Splits per line and per sentence; trims punctuation,
// bullets, emoji and unmatched brackets off each run.
const AR = /[؀-ۿݐ-ݿﭐ-﷿ﹰ-﻿«»]+/;
const OPS = /[=+×÷<>≤≥→]/;
const PAIRS = { '(': ')', '[': ']', '{': '}' };
const EDGE = /[\s:.,;!?،؛*•·\-\p{Extended_Pictographic}️]/u;
const LEAD = /^(?:[\s:.,;!?،؛*•·\p{Extended_Pictographic}\uFE0F\u200D]|-(?!\d))+/u;
const TAIL = /(?:[\s:.,;!?،؛*•·\-\p{Extended_Pictographic}\uFE0F\u200D])+$/u;
function core(s) {
  // Trim spaces, punctuation, bullets and emoji from both ends, and brackets
  // or quotes that are not matched inside the run.
  let a = 0, b = s.length;
  for (let k = 0; k < 8; k++) {
    a += (s.slice(a, b).match(LEAD)?.[0].length ?? 0);
    b -= (s.slice(a, b).match(TAIL)?.[0].length ?? 0);
    const t = s.slice(a, b), c = t[0], e = t[t.length - 1];
    if (!t) break;
    if (PAIRS[c] && !t.includes(PAIRS[c])) { a++; continue; }
    if (Object.values(PAIRS).includes(c)) { a++; continue; }               // a closer at the start
    if (PAIRS[e]) { b--; continue; }                                         // an opener at the end
    const opener = Object.keys(PAIRS).find((o) => PAIRS[o] === e);
    if (opener && !t.includes(opener)) { b--; continue; }
    if ((c === '"' || c === "'") && t.indexOf(c, 1) < 0) { a++; continue; }
    if ((e === '"' || e === "'") && t.lastIndexOf(e, t.length - 2) < 0) { b--; continue; }
    break;
  }
  return [a, b];
}
const isLtr = (t) => /[A-Za-z]/.test(t) || (OPS.test(t) && /\d/.test(t));
function splitMixed(text) {
  const out = [];
  let ar = '';
  const take = (piece) => {
    // "القسم A: 14 من 16": isolate the label only, so the number stays with the Arabic.
    const label = piece.match(/^([\s(]*)([A-Za-z][\w*]*)(\s*:\s*[\d.]+[\s)]*)$/);
    if (label && !OPS.test(piece)) { out.push(ar + label[1], label[2]); ar = label[3]; return; }
    const [a, b] = core(piece);
    const mid = piece.slice(a, b);
    if (b <= a || !isLtr(mid)) { ar += piece; return; }
    out.push(ar + piece.slice(0, a), mid); ar = piece.slice(b);
  };
  for (const piece of String(text).split(new RegExp(`(${AR.source})`, 'u'))) {
    if (!piece) continue;
    if (AR.test(piece) || !isLtr(piece)) { ar += piece; continue; }
    // One run per line and per sentence, so "agent. (b)" becomes two runs.
    for (const part of piece.split(/(\n+|(?<=[.!?])\s+(?=[(\[A-Za-z0-9]))/)) {
      if (!part) continue;
      if (/^\s+$/.test(part) || !isLtr(part)) ar += part; else take(part);
    }
  }
  out.push(ar);
  return out;
}
function mixed(text) {
  return splitMixed(text).map((part, i) => (i % 2 ? h('bdi', { dir: 'ltr', lang: 'en' }, part) : part));
}
// **bold** in the instructor's text is shown bold, not as asterisks.
function richAr(text) {
  return String(text).split(/\*\*(.+?)\*\*/s).flatMap((part, i) => (i % 2 ? [h('strong', {}, ...mixed(part))] : mixed(part)));
}
const arText = (text) => text && h('span', { class: 'pt-ar', dir: 'rtl', lang: 'ar' }, richAr(text));

// ---------- language ----------
applyLang();
$('langBtn').addEventListener('click', () => {
  applyLang(getLang() === 'ar' ? 'en' : 'ar');
  if (session && current.view === 'home') renderHome();
  if (session && current.view === 'item') renderItem(current.id);
  if (teacher && current.view === 'teacher') renderTeacher();
});

// ---------- theme ----------
function storedTheme() { try { return localStorage.getItem(THEME_KEY); } catch { return null; } }
function applyTheme(t) { if (t) document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme; }
applyTheme(storedTheme());
$('themeBtn').addEventListener('click', () => {
  const dark = document.documentElement.dataset.theme
    ? document.documentElement.dataset.theme === 'dark'
    : matchMedia('(prefers-color-scheme: dark)').matches;
  const next = dark ? 'light' : 'dark';
  applyTheme(next);
  try { localStorage.setItem(THEME_KEY, next); } catch { /* private mode */ }
});

// ---------- views ----------
function show(name) {
  current.view = name;
  for (const [k, el] of Object.entries(views)) el.hidden = k !== name;
  $('signOutBtn').hidden = name === 'login';
  document.body.classList.toggle('signed-in', name !== 'login');
  document.body.classList.toggle('wide', name === 'teacher');
  window.scrollTo(0, 0);
  $('main').focus({ preventScroll: true });
}

// ---------- sign in ----------
const form = $('loginForm'), btn = $('loginBtn'), err = $('loginError'), notice = $('loginNotice');

$('code').addEventListener('input', (e) => {
  // friendly grouping: XXXX-XXXX-XXXX while typing
  const raw = e.target.value.toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 24);
  const grouped = raw.match(/.{1,4}/g)?.join('-') ?? '';
  if (grouped !== e.target.value) e.target.value = grouped;
});

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  err.hidden = true; notice.hidden = true;
  btn.disabled = true;
  btn.querySelector('.btn-label').textContent = t('opening');
  try {
    session = await unlock($('sid').value, $('code').value);
    form.reset();
    if (session.data.role === 'teacher') {
      teacher = session;
      renderTeacher();
      history.replaceState({ view: 'teacher' }, '');
      show('teacher');
    } else {
      renderHome();
      history.replaceState({ view: 'home' }, '');
      show('home');
    }
    armIdle();
  } catch (ex) {
    if (ex && ex.message === 'offline') {
      notice.textContent = t('offline');
      notice.hidden = false;
    } else {
      err.hidden = false;
    }
    $('code').select();
  } finally {
    btn.disabled = false;
    btn.querySelector('.btn-label').textContent = t('openBtn');
  }
});

async function unlock(rawId, rawCode) {
  let meta;
  try {
    const r = await fetch('meta.json', { cache: 'no-store' });
    if (!r.ok) throw new Error();
    meta = await r.json();
  } catch { throw new Error('offline'); }
  if (!(meta.iterations >= ITERATIONS)) throw new Error('weak build');

  const id = normalizeId(rawId), code = normalizeToken(rawCode);
  // Same work whether or not the input is well-formed, so timing reveals nothing.
  const master = await deriveMaster(id ?? '0', code ?? 'INVALIDINPUT', fromHex(meta.deploySalt), meta.iterations);
  if (!id || !code) throw new Error('denied');
  const loc = await locatorOf(master);
  let res;
  try { res = await fetch(`bundles/${loc}.bin`, { cache: 'no-store' }); } catch { throw new Error('offline'); }
  if (!res.ok) throw new Error('denied');
  let plain;
  try { plain = await decryptBundle(master, loc, new Uint8Array(await res.arrayBuffer())); } catch { throw new Error('denied'); }
  master.fill(0);
  const { data, blobs } = unpackPayload(plain);
  if (data.role === 'teacher' ? data.teacher?.id !== id : data.student?.id !== id) throw new Error('denied');
  return { data, blobs, urls: new Map() };
}

const awardTitle = (a) => (getLang() === 'ar' ? a.titleAr : a.titleEn);

function blobUrl(i) {
  if (!session.urls.has(i)) {
    const b = session.blobs[i];
    session.urls.set(i, URL.createObjectURL(new Blob([b.bytes], { type: b.type })));
  }
  return session.urls.get(i);
}

function signOut(reason) {
  if (viewer.isOpen()) viewer.hide();
  for (const s of [session, teacher]) if (s) for (const u of s.urls.values()) URL.revokeObjectURL(u);
  session = null; teacher = null;
  clearTimeout(idleTimer);
  views.home.replaceChildren(); views.item.replaceChildren(); views.teacher.replaceChildren();
  form.reset(); err.hidden = true;
  notice.hidden = !reason; notice.textContent = reason ?? '';
  history.replaceState(null, '');
  show('login');
}
$('signOutBtn').addEventListener('click', () => signOut());

function armIdle() {
  clearTimeout(idleTimer);
  if (session) idleTimer = setTimeout(() => signOut(t('idle')), IDLE_MS);
}
for (const ev of ['pointerdown', 'keydown', 'scroll', 'touchstart']) addEventListener(ev, armIdle, { passive: true });

addEventListener('popstate', (e) => {
  if (!session) return;
  if (viewer.isOpen()) viewer.hide();
  if (teacher && (session === teacher || e.state?.view === 'teacher' || !e.state)) backToTeacher(false);
  else if (e.state?.view === 'item') renderItem(e.state.id, false);
  else { show('home'); }
});

// ---------- home ----------
function chip(status) { return h('span', { class: `chip ${status}` }, t('status')[status] ?? status); }

function renderHome() {
  const { student, categories, items, course } = session.data;
  const lab = student.lab ? t('lab', student.lab) : null;

  const hello = h('div', { class: 'hello' },
    h('p', { class: 'eyebrow' }, h('bdi', { dir: 'ltr' }, course?.code ?? 'AI4101'), ' · ', t('term')),
    h('h1', { id: 'homeTitle' }, h('bdi', { class: 'name', dir: 'rtl', lang: 'ar' }, student.name)),
    h('p', { class: 'hello-meta' },
      h('span', {}, t('id'), ' ', h('bdi', { class: 'mono', dir: 'ltr' }, student.id)),
      lab && h('span', {}, lab)));

  const rows = categories.map((c) => h('li', { class: 'marks-row' },
    h('span', { class: 'cat' }, t('categories')[c.key] ?? c.label, h('span', { class: 'weight' }, t('ofCourse', c.weight))),
    c.recorded
      ? h('span', { class: 'val' }, outOf(c.earned, c.outOf))
      : h('span', { class: 'val none' }, t('notMarked'))));
  const marks = h('section', { class: 'card marks', 'aria-labelledby': 'marksTitle' },
    h('h2', { id: 'marksTitle' }, t('marksTitle')),
    h('p', { class: 'marks-sub' }, t('marksSub')),
    h('ul', { class: 'marks-grid' }, rows),
    h('p', { class: 'marks-note' }, t('marksNote')));

  const groups = KIND_ORDER.map((kind) => {
    const label = t('kinds')[kind][0];
    const list = items.filter((i) => i.kind === kind);
    if (!list.length) return null;
    return h('section', { class: 'group' },
      h('h2', {}, label, h('span', { class: 'count' }, String(list.length))),
      h('ul', { class: 'items' }, list.map(itemCard)));
  });

  views.home.replaceChildren(...previewBanner(), hello, marks, ...groups.filter(Boolean));
}

function itemCard(it) {
  const open = it.state === 'published';
  const sub = [it.module ? t('module', it.module) : null, fmtDate(it.date)].filter(Boolean).join(' · ');
  const side = h('span', { class: 'item-side' },
    chip(it.status),
    it.status === 'graded' && h('span', { class: 'item-score' },
      it.award && h('img', { class: 'seal-mini', src: blobUrl(it.award.seal), alt: awardTitle(it.award), title: awardTitle(it.award), width: 20, height: 20 }),
      outOf(it.score, it.max)));
  return h('li', {}, h('button', {
    type: 'button', class: 'item-btn', disabled: !open,
    onclick: () => { history.pushState({ view: 'item', id: it.id }, ''); renderItem(it.id); },
  },
  en('span', { class: 'item-title' }, it.title),
  sub && h('span', { class: 'item-sub' }, sub),
  side));
}

// ---------- feedback: one card per part of the sheet ----------
// The summary becomes the first card (its title comes from summaryRef, or from a
// leading "Part A:" in the text). Points whose title starts with "Item" are the
// details of that first part, so they are shown inside its card.
function feedbackList(fb) {
  const points = fb.points ?? [];
  const isDetail = (p) => /^Item\b/.test(p.ref ?? '');
  const cards = [];
  if (fb.summary) {
    let ref = fb.summaryRef ?? null, text = fb.summary;
    const m = !ref && /^(Part [A-Z])\s*:\s*([\s\S]*)$/.exec(text);
    if (m) { ref = m[1]; text = m[2].charAt(0).toUpperCase() + m[2].slice(1); }
    const details = points.filter(isDetail);
    cards.push(h('li', {},
      ref && h('span', { class: 'ref' }, ref),
      h('span', { class: 'pt-text' }, text),
      arText(fb.summaryAr),
      details.length > 0 && h('ul', { class: 'subpoints' }, details.map((p) =>
        h('li', {}, h('span', { class: 'subref' }, p.ref), h('span', {}, p.text), arText(p.textAr))))));
  }
  for (const p of points) {
    if (fb.summary && isDetail(p)) continue;
    cards.push(h('li', {}, p.ref && h('span', { class: 'ref' }, p.ref), h('span', { class: 'pt-text' }, p.text), arText(p.textAr)));
  }
  return en('ul', { class: 'points' }, cards);
}

// ---------- one item ----------
function renderItem(id) {
  const it = session.data.items.find((x) => x.id === id);
  if (!it) return;
  current.id = id;
  const kindLabel = t('kinds')[it.kind]?.[1] ?? '';
  const meta = [kindLabel, it.module ? t('module', it.module) : null, fmtDate(it.date)].filter(Boolean).join(' · ');

  const parts = [
    ...previewBanner(),
    h('button', { type: 'button', class: 'back', onclick: () => history.back() },
      svg('M15 5l-7 7 7 7'), t('back')),
    h('div', { class: 'item-head' },
      en('h1', {}, it.title),
      h('div', { class: 'row' }, chip(it.status), h('span', {}, meta))),
  ];

  if (it.status === 'graded') {
    const line = h('div', { class: 'score-line' },
      outOf(it.score, it.max, 'big'),
      it.scaled != null && h('span', {}, t('scaled', fmt(it.scaled), fmt(it.weight))));
    if (it.award) {
      const a = it.award, cert = session.blobs[a.certificate];
      const ext = cert.type === 'image/png' ? 'png' : cert.type === 'image/webp' ? 'webp' : 'jpg';
      const name = `AI4101_${it.kind === 'midterm' ? 'Midterm' : it.id}_Certificate.${ext}`;
      parts.push(h('div', { class: `score-box has-award ${a.level}` },
        h('span', { class: 'seal-wrap' }, h('img', { class: 'seal', src: blobUrl(a.seal), alt: '', width: 72, height: 72 })),
        h('div', { class: 'score-main' }, line,
          h('p', { class: 'award-title' }, awardTitle(a)),
          h('a', { class: 'award-dl', href: blobUrl(a.certificate), download: name },
            svg('M12 4v11m0 0l-4-4m4 4l4-4M5 19h14', 'dl-ico'), t('awardDownload')))));
    } else {
      parts.push(h('div', { class: 'score-box' }, line));
    }
  }

  const intro = {
    completed: it.graded ? null : t('introCompleted'),
    graded: it.graded ? null : t('introPractice'),
    not_submitted: t('introMissing'),
    excused: t('introExcused'),
    pending: t('introPending'),
    open: it.due ? t('introOpen', fmtDue(it.due)) : null,
  }[it.status];

  const fb = it.feedback;
  if (intro || fb) {
    const panel = h('section', { class: 'card panel', 'aria-labelledby': 'fbTitle' }, h('h2', { id: 'fbTitle' }, fb ? t('feedback') : t('statusTitle')));
    if (intro) panel.append(h('p', { class: 'muted' }, intro));
    const hasAr = fb && [fb.summaryAr, ...(fb.points ?? []).map((p) => p.textAr)].some(Boolean);
    const langNote = hasAr ? t('feedbackLangBoth') : t('feedbackLang');
    if (fb && langNote) panel.append(h('p', { class: 'fb-lang' }, langNote));
    if (fb) panel.append(feedbackList(fb));
    // Advice on the student's written English: outside the mark, in Arabic.
    if (fb?.writing?.tipAr) panel.append(h('section', { class: 'writing-tip' },
      h('h3', {}, t('writingTitle')), arText(fb.writing.tipAr)));
    if (fb) panel.append(h('p', { class: 'review-note' }, t('reviewed')));
    parts.push(panel);
  }

  if (it.pages?.length) {
    const urls = it.pages.map(blobUrl);
    parts.push(h('section', { class: 'card panel', 'aria-labelledby': 'pgTitle' },
      h('h2', { id: 'pgTitle' }, t('sheet')),
      h('p', { class: 'muted' }, t('sheetHint')),
      h('div', { class: 'pages' }, urls.map((u, i) =>
        h('button', { type: 'button', class: 'page-thumb', onclick: () => viewer.show(urls, i), 'aria-label': t('openPage', i + 1) },
          h('img', { src: u, alt: '', loading: 'lazy' }), h('span', {}, t('page', i + 1)))))));
  }

  views.item.replaceChildren(...parts);
  show('item');
}


// ---------- the instructor's dashboard ----------
// The instructor's bundle holds every student's marks and the key to that
// student's own bundle; opening a student decrypts that bundle here, so the
// instructor sees the page exactly as the student does.
const tc = (k, ...a) => { const v = t('tc')[k]; return typeof v === 'function' ? v(...a) : v; };
const pct = (x) => `${Math.round(x)}%`;
const studentTotal = (st) => {
  const earned = st.categories.reduce((s, c) => s + c.earned, 0), outOf = st.categories.reduce((s, c) => s + c.outOf, 0);
  return outOf ? { earned, outOf, p: (earned / outOf) * 100 } : null;
};
const median = (xs) => { const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const tState = { q: '', lab: '', sort: 'name', dir: 1, practice: false };
// The students in the order the dashboard table shows them (lab, search and sort applied):
// Previous / Next on a student's page walk this list.
let tOrder = [];

function previewBanner() {
  if (!session?.preview || !teacher) return [];
  const list = tOrder.length ? tOrder : teacher.data.students;
  const k = list.findIndex((s) => s.id === session.data.student.id);
  // Moving to another student keeps the same item open, so one assessment can be read student after student.
  const goTo = (st) => { if (st && st.id !== session.data.student.id) openAsStudent(st, null, { itemId: current.view === 'item' ? current.id : null, replace: true }); };
  const step = (d) => goTo(list[((k < 0 ? 0 : k) + d + list.length) % list.length]);
  const dl = 'tStudentList';
  const jump = h('input', { type: 'search', class: 't-search preview-jump', list: dl, placeholder: tc('pick'), 'aria-label': tc('pick'), autocomplete: 'off',
    onchange: (e) => {
      const v = e.target.value.trim(), id = (v.match(/\d{6,}/) ?? [])[0];
      const st = list.find((s) => s.id === id) ?? list.find((s) => v && s.name.includes(v));
      if (st) goTo(st); else e.target.select();
    } });
  return [h('div', { class: 'preview-banner', role: 'status' },
    h('span', { class: 'preview-text' }, tc('banner')),
    h('div', { class: 'preview-tools' },
      h('div', { class: 'preview-nav' },
        h('button', { type: 'button', class: 'preview-step', onclick: () => step(-1) }, svg('M15 5l-7 7 7 7', 'chev'), h('span', {}, tc('prev'))),
        h('span', { class: 'preview-pos' }, h('bdi', { dir: 'ltr' }, k < 0 ? `${list.length}` : `${k + 1} / ${list.length}`)),
        h('button', { type: 'button', class: 'preview-step', onclick: () => step(1) }, h('span', {}, tc('next')), svg('M9 5l7 7-7 7', 'chev'))),
      jump, h('datalist', { id: dl }, ...list.map((s) => h('option', { value: `${s.id} · ${s.name}` }))),
      h('button', { type: 'button', class: 'preview-back', onclick: () => backToTeacher() }, svg('M15 5l-7 7 7 7', 'chev'), tc('back'))))];
}

async function openAsStudent(st, button, opts = {}) {
  if (button) { button.disabled = true; button.dataset.label = button.textContent; button.textContent = tc('opening'); }
  try {
    const master = fromHex(st.master);
    const loc = await locatorOf(master);
    const res = await fetch(`bundles/${loc}.bin`, { cache: 'no-store' });
    if (!res.ok) throw new Error();
    const plain = await decryptBundle(master, loc, new Uint8Array(await res.arrayBuffer()));
    master.fill(0);
    const { data, blobs } = unpackPayload(plain);
    if (data.student?.id !== st.id) throw new Error();
    if (session && session !== teacher) for (const u of session.urls.values()) URL.revokeObjectURL(u);
    if (viewer.isOpen()) viewer.hide();
    session = { data, blobs, urls: new Map(), preview: true };
    renderHome();
    if (opts.replace) history.replaceState({ view: 'home' }, ''); else history.pushState({ view: 'home' }, '');
    show('home');
    if (opts.itemId && data.items.some((i) => i.id === opts.itemId)) {
      // Moving between students while an item is open: the item page replaces the current entry,
      // and Back still leads to this student's own list.
      history.replaceState({ view: 'item', id: opts.itemId }, '');
      renderItem(opts.itemId);
    }
    window.scrollTo(0, 0);
  } catch {
    alertBox(tc('failed'));
    if (button) { button.disabled = false; button.textContent = button.dataset.label; }
  }
}

function backToTeacher(push = true) {
  if (viewer.isOpen()) viewer.hide();
  if (session && session !== teacher) for (const u of session.urls.values()) URL.revokeObjectURL(u);
  session = teacher;
  views.home.replaceChildren(); views.item.replaceChildren();
  if (push) history.pushState({ view: 'teacher' }, '');
  renderTeacher();
  show('teacher');
}

function alertBox(msg) {
  const box = views.teacher.querySelector('.t-error');
  if (box) { box.textContent = msg; box.hidden = false; }
}

function renderTeacher() {
  const T = teacher.data;
  // One lab section or all of them: everything below (tiles, alerts, stats, table) follows this choice.
  const labs = [...new Set(T.students.map((s) => s.lab).filter(Boolean))].sort();
  if (tState.lab && !labs.includes(tState.lab)) tState.lab = '';
  const STU = tState.lab ? T.students.filter((s) => s.lab === tState.lab) : T.students;
  const ar = getLang() === 'ar';
  const pub = T.items.filter((i) => i.state === 'published');
  const scored = pub.filter((i) => STU.some((s) => typeof s.items.find((x) => x.id === i.id)?.score === 'number'));
  const shown = pub.filter((i) => scored.includes(i) || i.graded);
  const cats = T.categories.filter((c) => STU.some((s) => s.categories.find((x) => x.key === c.key)?.recorded));
  const rec = (st, id) => st.items.find((x) => x.id === id) ?? {};
  const totals = STU.map(studentTotal).filter(Boolean);
  const avg = totals.length ? totals.reduce((s, x) => s + x.p, 0) / totals.length : null;

  // follow-up lists
  const pending = [], missing = [], certs = [];
  for (const st of STU) for (const i of pub) {
    const r = rec(st, i.id);
    if (r.status === 'pending') pending.push({ st, i });
    if (r.status === 'not_submitted' && i.graded && i.weight) missing.push({ st, i });
    if (r.award) certs.push({ st, i, level: r.award });
  }
  const low = STU.map((st) => ({ st, tot: studentTotal(st) })).filter((x) => x.tot && x.tot.p < 60).sort((a, b) => a.tot.p - b.tot.p);
  const watchSet = new Set([...pending, ...missing, ...low].map((x) => x.st.id));
  const watch = watchSet.size;
  const nOf = (arr) => new Set(arr.map((x) => x.st.id)).size;
  const joinSub = (parts) => parts.filter(Boolean).join(' · ');
  const watchSub = watch ? joinSub([['pending', pending], ['missing', missing], ['low', low]].map(([k, a]) => nOf(a) ? `${nOf(a)} ${tc('subWatch')[k]}` : null)) : tc('subNone');
  const kindCounts = {}; for (const i of pub) kindCounts[i.kind] = (kindCounts[i.kind] ?? 0) + 1;
  const nPractice = pub.filter((i) => !i.graded).length;
  const pubSub = joinSub([...Object.entries(kindCounts).map(([k, n]) => `${n} ${tc('subKinds')[k] ?? k}`), nPractice ? tc('subPractice', nPractice) : null]);
  const certSub = joinSub(['excellence', 'distinction'].map((l) => { const n = certs.filter((c) => c.level === l).length; return n ? `${n} ${tc('subCert')[l]}` : null; }));
  const outOfMax = Math.max(0, ...STU.map((st) => studentTotal(st)?.outOf ?? 0));

  const name = (st) => h('bdi', { dir: 'rtl', lang: 'ar' }, st.name);
  const openBtn = (st) => h('button', { type: 'button', class: 't-link', title: tc('open'), onclick: (e) => openAsStudent(st, e.currentTarget) }, name(st));

  const hero = h('header', { class: 't-hero' },
    h('div', { class: 't-crest', 'aria-hidden': 'true' }, h('span', {}, ar ? 'أ' : 'A')),
    h('div', { class: 't-hero-text' },
      h('p', { class: 't-eyebrow' }, h('bdi', { dir: 'ltr' }, T.course?.code ?? 'AI4101'), ' · ', tc('course'), ' · ', t('term')),
      h('h1', { id: 'teacherTitle' }, ar ? T.teacher.nameAr : T.teacher.name),
      h('p', { class: 't-sub' }, tc('title'))));

  const labBar = labs.length > 1 ? h('div', { class: 't-labbar', role: 'group', 'aria-label': tc('colLab') },
    ...['', ...labs].map((l) => h('button', { type: 'button', class: 't-lab-btn', 'aria-pressed': String(tState.lab === l),
      onclick: () => { if (tState.lab !== l) { tState.lab = l; renderTeacher(); } } }, l ? tc('lab', l) : tc('allLabs')))) : null;
  const kpiBody = (label, value, sub) => [h('bdi', { class: 't-kpi-v', dir: 'ltr' }, value), h('span', { class: 't-kpi-l' }, label), sub ? h('span', { class: 't-kpi-s' }, sub) : null];
  const kpi = (label, value, sub, onclick) => onclick
    ? h('li', { class: 't-kpi t-kpi-go' }, h('button', { type: 'button', class: 't-kpi-btn', title: tc('jump'), onclick }, ...kpiBody(label, value, sub)))
    : h('li', { class: 't-kpi' }, ...kpiBody(label, value, sub));
  const kpis = h('ul', { class: 't-kpis' },
    kpi(tc('students'), String(STU.length)),
    kpi(tc('published'), String(pub.length), pubSub),
    kpi(tc('classAvg'), avg == null ? '—' : pct(avg), outOfMax ? tc('subAvg', fmt(outOfMax)) : null),
    kpi(tc('certificates'), String(certs.length), certSub),
    kpi(tc('toWatch'), String(watch), watchSub, () => { const el = views.teacher.querySelector('#tAlerts'); el?.scrollIntoView({ behavior: 'smooth', block: 'start' }); el?.focus({ preventScroll: true }); }));

  const group = (title, cls, rows, n = rows.length) => rows.length ? h('section', { class: `t-alert ${cls}` },
    h('h3', {}, title, h('span', { class: 'count' }, String(n))), h('ul', {}, rows)) : null;
  const byItem = (list, row) => pub.flatMap((it) => {
    const xs = list.filter((x) => x.i.id === it.id);
    return xs.length ? [h('li', { class: 't-sub' }, en('span', {}, it.title)), ...xs.map(row)] : [];
  });
  // Assessments still open (a due date, no record yet): shown first, with how many have submitted.
  const openItems = pub.filter((i) => i.graded && STU.some((s) => rec(s, i.id).status === 'open'));
  const openRows = openItems.map((i) => {
    const nDone = STU.filter((s) => rec(s, i.id).status === 'completed').length, nOpen = STU.filter((s) => rec(s, i.id).status === 'open').length;
    return h('li', { class: 't-open-row' }, en('strong', {}, i.title),
      h('span', { class: 'muted' }, h('bdi', { dir: 'ltr' }, String(nDone)), ` ${tc('done')} · `, h('bdi', { dir: 'ltr' }, String(nOpen)), ` ${tc('notYet')}`),
      i.due ? h('span', { class: 'muted t-due' }, tc('dueBy', fmtDue(i.due))) : null);
  });
  const goldFirst = (a, b) => (a.level === 'excellence' ? 0 : 1) - (b.level === 'excellence' ? 0 : 1);
  const alerts = h('section', { class: 'card t-card', id: 'tAlerts', tabindex: '-1' }, h('h2', {}, tc('alerts')),
    h('p', { class: 't-error alert', hidden: true, role: 'alert' }),
    watch + certs.length + openItems.length === 0 ? h('p', { class: 'muted' }, tc('noAlerts')) : h('div', { class: 't-alerts' },
      group(tc('openT'), 'open', openRows),
      group(tc('pendingT'), 'pending', byItem(pending, ({ st }) => h('li', {}, openBtn(st))), pending.length),
      group(tc('missingT'), 'missing', byItem(missing, ({ st }) => h('li', {}, openBtn(st))), missing.length),
      group(tc('lowT'), 'low', low.map(({ st, tot }) => h('li', {}, openBtn(st), h('span', { class: 'muted' }, ' · ', outOf(tot.earned, tot.outOf), ' · ', h('bdi', { dir: 'ltr' }, pct(tot.p)))))),
      group(tc('certT'), 'cert', byItem([...certs].sort(goldFirst), ({ st, level }) => h('li', {}, h('span', { class: `t-medal ${level}`, 'aria-hidden': 'true' }), openBtn(st))), certs.length)));

  const itemCards = shown.map((i) => {
    const recs = STU.map((st) => rec(st, i.id));
    const xs = recs.filter((r) => typeof r.score === 'number').map((r) => r.score);
    const nMiss = recs.filter((r) => r.status === 'not_submitted').length, nPend = recs.filter((r) => r.status === 'pending').length;
    const nOpen = recs.filter((r) => r.status === 'open').length, nDone = i.graded ? recs.filter((r) => r.status === 'completed').length : 0;
    const cnt = (n, label) => n ? [' · ', h('bdi', { dir: 'ltr' }, String(n)), ` ${label}`] : [];
    const bins = 8, counts = Array(bins).fill(0);
    for (const x of xs) counts[Math.min(bins - 1, Math.floor((x / i.max) * bins))]++;
    const peak = Math.max(1, ...counts);
    const stat = (l, v) => h('div', { class: 't-stat' }, h('span', { class: 'l' }, l), h('bdi', { class: 'v', dir: 'ltr' }, v));
    const kind = t('kinds')[i.kind]?.[1] ?? '';
    return h('li', { class: 'card t-item' },
      h('div', { class: 't-item-head' },
        en('h3', {}, i.title),
        h('span', { class: 'muted' }, kind, i.graded ? (i.weight ? ` · ${t('ofCourse', i.weight)}` : '') : ` · ${tc('practice')}`)),
      h('p', { class: 't-item-n' }, h('bdi', { dir: 'ltr' }, String(xs.length)), ` ${tc('marked')}`,
        nMiss ? ' · ' : null, nMiss ? h('bdi', { dir: 'ltr' }, String(nMiss)) : null, nMiss ? ` ${tc('missing')}` : null,
        nPend ? ' · ' : null, nPend ? h('bdi', { dir: 'ltr' }, String(nPend)) : null, nPend ? ` ${tc('pending')}` : null,
        ...cnt(nDone, tc('done')), ...cnt(nOpen, tc('notYet'))),
      xs.length ? h('div', { class: 't-stats' },
        stat(tc('mean'), fmt(Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 100) / 100)),
        stat(tc('median'), fmt(median(xs))), stat(tc('min'), fmt(Math.min(...xs))), stat(tc('max'), fmt(Math.max(...xs)))) : null,
      xs.length ? h('div', { class: 't-hist', dir: 'ltr', 'aria-hidden': 'true' },
        ...counts.map((c, k) => h('span', { class: 'bar', style: `height:${Math.max(4, (c / peak) * 100)}%`, title: `${fmt((k * i.max) / bins)}–${fmt(((k + 1) * i.max) / bins)}: ${c}` },
          c ? h('em', {}, String(c)) : null))) : null,
      xs.length ? h('div', { class: 't-hist-axis', dir: 'ltr', 'aria-hidden': 'true' }, h('span', {}, '0'), h('span', {}, fmt(i.max))) : null);
  });

  // table
  const search = h('input', { type: 'search', class: 't-search', placeholder: tc('search'), 'aria-label': tc('search'),
    oninput: (e) => { tState.q = e.target.value; fill(); } });
  search.value = tState.q;
  const count = h('span', { class: 'muted t-count' });
  const browse = h('button', { type: 'button', class: 't-browse', onclick: (e) => { if (tOrder[0]) openAsStudent(tOrder[0], e.currentTarget); } }, tc('browse'));
  // Table columns: practice work (ungraded) only when asked for, and no item column that repeats its
  // category column (the only item in the category, with max = weight = the category's weight).
  const repeatsCategory = (i) => {
    const c = T.categories.find((x) => x.key === i.category);
    const inCat = pub.filter((x) => x.category === i.category && x.graded && x.weight);
    return !!c && inCat.length === 1 && i.weight === c.weight && i.max === i.weight && cats.includes(c);
  };
  const tableItems = shown.filter((i) => (i.graded || tState.practice) && !repeatsCategory(i));
  const practiceBox = pub.some((i) => !i.graded && shown.includes(i))
    ? h('label', { class: 't-check' }, (() => { const cb = h('input', { type: 'checkbox', onchange: (e) => { tState.practice = e.target.checked; renderTeacher(); } }); cb.checked = tState.practice; return cb; })(), h('span', {}, tc('showPractice')))
    : null;
  const cols = [
    { key: 'name', label: tc('colStudent'), val: (st) => st.name },
    { key: 'lab', label: tc('colLab'), val: (st) => st.lab ?? '' },
    ...tableItems.map((i) => ({ key: 'i:' + i.id, label: i.title, en: true, sub: `/${fmt(i.max)}`, val: (st) => rec(st, i.id).score ?? -1, item: i })),
    ...cats.map((c) => ({ key: 'c:' + c.key, label: t('categories')[c.key] ?? c.label, sub: `/${fmt(c.weight)}`, val: (st) => st.categories.find((x) => x.key === c.key)?.earned ?? -1, cat: c })),
    { key: 'total', label: tc('colTotal'), sub: '%', val: (st) => studentTotal(st)?.p ?? -1 },
  ];
  const thead = h('thead', {}, h('tr', {}, ...cols.map((c) => h('th', { scope: 'col', class: c.key === 'name' ? 'sticky' : 'num' },
    h('button', { type: 'button', class: 't-sort', onclick: () => { tState.dir = tState.sort === c.key ? -tState.dir : (c.key === 'name' || c.key === 'lab' ? 1 : -1); tState.sort = c.key; fill(); } },
      c.en ? en('span', {}, c.label) : h('span', {}, c.label), c.sub ? h('small', {}, h('bdi', { dir: 'ltr' }, c.sub)) : null)))));
  const tbody = h('tbody');
  const cell = (st, c) => {
    if (c.key === 'name') return h('th', { scope: 'row', class: 'sticky' }, h('div', { class: 't-namecell' },
      h('div', {}, openBtn(st), h('span', { class: 't-id' }, h('bdi', { dir: 'ltr' }, st.id))),
      h('button', { type: 'button', class: 't-view-btn', onclick: (e) => openAsStudent(st, e.currentTarget) }, tc('view'))));
    if (c.key === 'lab') return h('td', { class: 'num' }, st.lab ?? '');
    if (c.item) {
      const r = rec(st, c.item.id);
      if (typeof r.score === 'number') return h('td', { class: `num${r.score / c.item.max < 0.5 ? ' lowv' : ''}` }, r.award ? h('span', { class: `t-medal ${r.award}`, 'aria-hidden': 'true' }) : null, h('bdi', { dir: 'ltr' }, fmt(r.score)));
      return h('td', { class: 'num' }, h('span', { class: `chip ${r.status}` }, t('status')[r.status] ?? r.status ?? '—'));
    }
    if (c.cat) { const x = st.categories.find((y) => y.key === c.cat.key); return h('td', { class: 'num' }, x?.recorded ? outOf(x.earned, x.outOf) : '—'); }
    const tot = studentTotal(st);
    return h('td', { class: `num strong${tot && tot.p < 60 ? ' lowv' : ''}` }, tot ? h('bdi', { dir: 'ltr' }, pct(tot.p)) : '—');
  };
  function fill() {
    const q = tState.q.trim().toLowerCase();
    const col = cols.find((c) => c.key === tState.sort) ?? cols[0];
    const rows = STU
      .filter((st) => (!tState.lab || st.lab === tState.lab) && (!q || st.name.toLowerCase().includes(q) || st.id.includes(q)))
      .sort((a, b) => { const x = col.val(a), y = col.val(b); return (typeof x === 'string' ? x.localeCompare(y, 'ar') : x - y) * tState.dir; });
    tOrder = rows;
    browse.disabled = !rows.length;
    tbody.replaceChildren(...rows.map((st) => h('tr', {}, ...cols.map((c) => cell(st, c)))));
    count.textContent = tc('shown', rows.length, STU.length);
    thead.querySelectorAll('th').forEach((th, k) => th.setAttribute('aria-sort', k === cols.indexOf(col) ? (tState.dir > 0 ? 'ascending' : 'descending') : 'none'));
  }
  fill();
  const table = h('section', { class: 'card t-card' },
    h('div', { class: 't-table-head' }, h('h2', {}, tc('tableT')), h('div', { class: 't-tools' }, search, practiceBox, count, browse)),
    h('div', { class: 't-scroll' }, h('table', { class: 't-table' }, thead, tbody)));

  views.teacher.replaceChildren(hero, labBar, kpis, alerts,
    h('section', { class: 't-items-wrap' }, h('h2', { class: 't-h2' }, tc('itemsT')), h('ul', { class: 't-items' }, ...itemCards)),
    table);
}
