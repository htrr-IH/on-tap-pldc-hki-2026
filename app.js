(() => {
  'use strict';

  const DATA = window.PLDC_DATA;
  const QUESTIONS = DATA.questions.map((row) => ({
    id: `c${row[0]}_q${row[1]}`,
    chapter: row[0],
    number: row[1],
    tag: row[2] === 1 ? 'standard' : 'extra',
    q: row[3],
    options: row[4],
    answer: row[5],
    hint: row[6] || '',
  }));
  const Q_MAP = new Map(QUESTIONS.map((q) => [q.id, q]));
  const CHAPTERS = DATA.chapters;
  const CH_MAP = new Map(CHAPTERS.map((c) => [c.id, c]));
  const FOCUS_CHAPTERS = new Set([2, 8, 9]);
  const LETTERS = ['A', 'B', 'C', 'D'];
  const STORAGE_KEY = 'pldc_quiz_state_v1';
  const SESSION_KEY = 'pldc_quiz_session_v1';
  const THEME_KEY = 'pldc_quiz_theme_v1';

  // ---- Seeded PRNG ----
  function hashSeed(str) {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function mulberry32(a) {
    return function () {
      let t = (a += 0x6d2b79f5);
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function seededShuffle(arr, rng) {
    const out = arr.slice();
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  }

  function randomCode(len = 4) {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let s = '';
    for (let i = 0; i < len; i++) {
      s += chars[Math.floor(Math.random() * chars.length)];
    }
    return s;
  }

  // ---- Vietnamese diacritic-insensitive normalize ----
  function normVi(str) {
    return (str || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd')
      .replace(/Đ/g, 'd');
  }

  function escapeHtml(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // Always provide feedback after a wrong answer. Existing curated hints take priority;
  // otherwise be transparent that the bank has not yet got a detailed explanation.
  function getExplanation(q) {
    if (q.hint) return q.hint;
    return `Đáp án đúng là ${LETTERS[q.answer]}: ${q.options[q.answer]}. Câu này hiện chưa có lời giải chi tiết trong ngân hàng câu hỏi; hãy đối chiếu phương án đúng với khái niệm hoặc điều kiện được hỏi.`;
  }

  function formatTime(sec) {
    const s = Math.max(0, Math.floor(sec));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }

  function formatDateShort(ts) {
    try {
      const d = new Date(ts);
      return d.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit' }) + ' ' +
        d.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
    } catch {
      return '';
    }
  }

  // ---- Challenge Code Encode / Decode ----
  // Format: PLDC-<chapters>-<count>-<tag>-<flags>-<seed>[-<min>M]
  // Example: PLDC-289-40-A-SOE-K7M2-45M  (flags: S=shuffleQ, O=shuffleOpt, E=exam)
  function buildChallengeCode(cfg) {
    const chPart = cfg.chapters.length === 9 ? 'ALL' : cfg.chapters.slice().sort((a, b) => a - b).join('');
    const tagPart = cfg.tagFilter === 'standard' ? 'T' : cfg.tagFilter === 'extra' ? 'B' : 'A';
    const flags = (cfg.shuffleQ ? 'S' : '') + (cfg.shuffleOpts ? 'O' : '') + (cfg.mode === 'exam' ? 'E' : '');
    const countPart = cfg.count === 0 ? '0' : String(cfg.count);
    const timeSuffix = cfg.timeLimitMin > 0 ? `-${cfg.timeLimitMin}M` : '';
    return `PLDC-${chPart}-${countPart}-${tagPart}-${flags || 'N'}-${cfg.seed}${timeSuffix}`;
  }

  function parseChallengeCode(raw) {
    const cleaned = (raw || '').trim().toUpperCase().replace(/\s+/g, '');
    const m = cleaned.match(/^PLDC-(ALL|[1-9]+)-(\d+)-([TBA])-([SOEN]+)-([A-Z0-9]{2,10})(?:-(\d{1,3})M)?$/);
    if (!m) return null;
    const chPart = m[1];
    const chapters = chPart === 'ALL'
      ? [1, 2, 3, 4, 5, 6, 7, 8, 9]
      : [...new Set(chPart.split('').map(Number))];
    const count = parseInt(m[2], 10);
    const tagFilter = m[3] === 'T' ? 'standard' : m[3] === 'B' ? 'extra' : 'all';
    const flags = m[4];
    const seed = m[5];
    const mode = flags.includes('E') ? 'exam' : 'practice';
    const explicitMin = m[6] ? parseInt(m[6], 10) : null;
    return {
      chapters,
      count,
      tagFilter,
      shuffleQ: flags.includes('S'),
      shuffleOpts: flags.includes('O'),
      mode,
      timeLimitMin: explicitMin !== null ? explicitMin : (mode === 'exam' && count === 40 ? 45 : mode === 'exam' && count >= 20 ? Math.min(60, Math.round(count * 1.1)) : 0),
      seed,
    };
  }

  // ---- Smart Option Shuffler (preserves "Cả 3 đáp án trên" / letter refs) ----
  const ALL_ABOVE_RE = /(cả\s+(2|3|hai|ba)\s+(đáp án|bộ phận|ý|phương án|nội dung|trường hợp|quyền|điều kiện|câu|hành vi|biện pháp|chức năng|đặc điểm|nguyên tắc|hình thức|loại|yếu tố|chủ thể|cơ quan|yêu cầu)|tất cả\s+(các\s+|ba\s+|3\s+|hai\s+|2\s+)?(đáp án|phương án|ý|nội dung|trường hợp|điều kiện|câu|điều trên|những|yêu cầu)|đều đúng|đều sai|đáp án trên|phương án trên|nêu trên|ở trên|kể trên|không có\s+(đáp án|bộ phận|ý|phương án)\s+nào)/i;
  const LETTER_REF_RE = /(\b(đáp án|phương án|ý)\s+[abcd]\b|\bcả\s+[abc]\s*(,|và)\s*[bcd]\b|\b[ab]\s+và\s+[bc]\b)/i;

  function smartShuffleOptOrder(options, rng) {
    if (options.some((o) => LETTER_REF_RE.test(o))) {
      return [0, 1, 2, 3];
    }
    if (ALL_ABOVE_RE.test(options[3] || '')) {
      return [...seededShuffle([0, 1, 2], rng), 3];
    }
    return seededShuffle([0, 1, 2, 3], rng);
  }

  // ---- Persistent State ----
  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        return {
          studentName: parsed.studentName || '',
          wrongIds: Array.isArray(parsed.wrongIds) ? parsed.wrongIds : [],
          bookmarkedIds: Array.isArray(parsed.bookmarkedIds) ? parsed.bookmarkedIds : [],
          masteredIds: Array.isArray(parsed.masteredIds) ? parsed.masteredIds : [],
          history: Array.isArray(parsed.history) ? parsed.history : [],
        };
      }
    } catch {}
    return {
      studentName: '',
      wrongIds: [],
      bookmarkedIds: [],
      masteredIds: [],
      history: [],
    };
  }

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {}
  }

  function loadSavedSession() {
    try {
      const raw = localStorage.getItem(SESSION_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function saveSession(sess) {
    try {
      if (!sess) localStorage.removeItem(SESSION_KEY);
      else localStorage.setItem(SESSION_KEY, JSON.stringify(sess));
    } catch {}
  }

  const state = loadState();

  const config = {
    chapters: [1, 2, 3, 4, 5, 6, 7, 8, 9],
    mode: 'practice', // practice | exam
    tagFilter: 'all', // all | standard | extra
    count: 40,        // 0 = all
    timeLimitMin: 0,  // 0 = unlimited
    shuffleQ: true,
    shuffleOpts: true,
  };

  let activeView = 'home';
  let session = null;
  let lastResult = null;
  let timerHandle = null;
  let showPalette = false;
  let reviewFilter = 'all';
  let bankSearch = '';
  let bankChapter = 'all';
  let bankTag = 'all';
  let bankScope = 'all'; // all | wrong | bookmarked
  let bankHideAnswers = false;
  let bankRevealed = new Set();
  let bankLimit = 40;

  // ---- Helpers ----
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  let toastTimer = null;
  function showToast(msg) {
    const el = $('#toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
  }

  async function copyText(text, successMsg = 'Đã sao chép!') {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        showToast(successMsg);
        return true;
      }
    } catch {}
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      showToast(successMsg);
      return true;
    } catch {
      showToast('Không thể sao chép tự động, hãy chọn và copy thủ công.');
      return false;
    }
  }

  // ---- Theme ----
  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    try { localStorage.setItem(THEME_KEY, theme); } catch {}
    const btn = $('#themeToggle');
    if (btn) {
      btn.setAttribute('aria-label', theme === 'dark' ? 'Chuyển sang giao diện sáng' : 'Chuyển sang giao diện tối');
      btn.innerHTML = theme === 'dark'
        ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32l1.41 1.41M2 12h2m16 0h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>'
        : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';
    }
  }

  function initTheme() {
    if (window.__PLDC_ARTIFACT_MODE) return;
    let saved = null;
    try { saved = localStorage.getItem(THEME_KEY); } catch {}
    const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    applyTheme(saved || (prefersDark ? 'dark' : 'light'));
  }

  // ---- Navigation ----
  function setView(viewName) {
    if (activeView === 'quiz' && viewName !== 'quiz') {
      stopTimer();
    }
    activeView = viewName;
    $$('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${viewName}`));
    $$('.nav-tab').forEach((t) => {
      const target = t.dataset.view;
      t.classList.toggle('active', target === viewName || (viewName === 'results' && target === 'home'));
    });
    if (viewName === 'home') renderHome();
    if (viewName === 'bank') renderBank();
    if (viewName === 'history') renderHistory();
    if (viewName === 'quiz') renderQuiz();
    if (viewName === 'results') renderResults();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  // ---- Build Quiz Session ----
  function getMatchingQuestions(cfg) {
    const chSet = new Set(cfg.chapters);
    return QUESTIONS.filter((q) => {
      if (!chSet.has(q.chapter)) return false;
      if (cfg.tagFilter !== 'all' && q.tag !== cfg.tagFilter) return false;
      return true;
    });
  }

  function startQuizFromPool(pool, opts) {
    if (!pool.length) {
      showToast('Không có câu hỏi nào phù hợp với bộ lọc hiện tại.');
      return;
    }
    const seed = opts.seed || randomCode(4);
    const rng = mulberry32(hashSeed(seed));
    let selected = pool.slice();
    if (opts.shuffleQ) {
      selected = seededShuffle(selected, rng);
    }
    if (opts.count > 0 && opts.count < selected.length) {
      selected = selected.slice(0, opts.count);
    }

    const items = selected.map((q) => {
      const order = opts.shuffleOpts ? smartShuffleOptOrder(q.options, rng) : [0, 1, 2, 3];
      return {
        id: q.id,
        optOrder: order, // maps displayIdx -> originalIdx
      };
    });

    session = {
      id: `${Date.now()}`,
      label: opts.label || 'Luyện tập',
      code: opts.code || null,
      mode: opts.mode || 'practice',
      timeLimitSec: (opts.timeLimitMin || 0) * 60,
      startedAt: Date.now(),
      elapsedSec: 0,
      items,
      answers: {},    // qId -> displayIdx (0..3)
      flagged: {},    // qId -> true
      hintShown: {},  // qId -> true
      currentIdx: 0,
    };
    showPalette = false;
    saveSession(session);
    setView('quiz');
    startTimer();
  }

  function startCustomQuiz() {
    if (config.chapters.length === 0) {
      showToast('Hãy chọn ít nhất 1 chương.');
      return;
    }
    const pool = getMatchingQuestions(config);
    if (!pool.length) {
      showToast('Không có câu hỏi nào phù hợp.');
      return;
    }
    const seed = randomCode(4);
    const cfgCopy = { ...config, seed };
    const code = buildChallengeCode(cfgCopy);
    const chLabel = config.chapters.length === 9
      ? 'Toàn bộ 9 chương'
      : `Chương ${config.chapters.slice().sort((a, b) => a - b).join(', ')}`;
    startQuizFromPool(pool, {
      label: config.mode === 'exam' ? `Thi thử • ${chLabel}` : `Luyện tập • ${chLabel}`,
      code,
      mode: config.mode,
      count: config.count,
      timeLimitMin: config.timeLimitMin,
      shuffleQ: config.shuffleQ,
      shuffleOpts: config.shuffleOpts,
      seed,
    });
  }

  function startFromChallengeCode(raw) {
    const parsed = parseChallengeCode(raw);
    if (!parsed) {
      showToast('Mã đề không hợp lệ. Ví dụ: PLDC-ALL-40-A-SOE-K7M2');
      return false;
    }
    const pool = getMatchingQuestions(parsed);
    if (!pool.length) {
      showToast('Mã đề không khớp câu hỏi nào.');
      return false;
    }
    const code = buildChallengeCode(parsed);
    startQuizFromPool(pool, {
      label: `Mã đề bạn bè • ${code}`,
      code,
      mode: parsed.mode,
      count: parsed.count,
      timeLimitMin: parsed.timeLimitMin,
      shuffleQ: parsed.shuffleQ,
      shuffleOpts: parsed.shuffleOpts,
      seed: parsed.seed,
    });
    return true;
  }

  function startPreset(preset) {
    if (preset === 'mock40') {
      const seed = randomCode(4);
      const cfg = {
        chapters: [1, 2, 3, 4, 5, 6, 7, 8, 9],
        tagFilter: 'all',
        count: 40,
        mode: 'exam',
        timeLimitMin: 45,
        shuffleQ: true,
        shuffleOpts: true,
        seed,
      };
      startQuizFromPool(getMatchingQuestions(cfg), {
        ...cfg,
        label: 'Thi thử 40 câu (45 phút)',
        code: buildChallengeCode(cfg),
      });
    } else if (preset === 'focus') {
      const seed = randomCode(4);
      const cfg = {
        chapters: [2, 8, 9],
        tagFilter: 'all',
        count: 40,
        mode: 'practice',
        timeLimitMin: 0,
        shuffleQ: true,
        shuffleOpts: true,
        seed,
      };
      startQuizFromPool(getMatchingQuestions(cfg), {
        ...cfg,
        label: 'Trọng tâm (C2, C8, C9)',
        code: buildChallengeCode(cfg),
      });
    } else if (preset === 'standard') {
      const seed = randomCode(4);
      const cfg = {
        chapters: [1, 2, 3, 4, 5, 6, 7, 8, 9],
        tagFilter: 'standard',
        count: 0,
        mode: 'practice',
        timeLimitMin: 0,
        shuffleQ: true,
        shuffleOpts: true,
        seed,
      };
      startQuizFromPool(getMatchingQuestions(cfg), {
        ...cfg,
        label: 'Chỉ câu [Tiêu chuẩn] (154 câu)',
        code: buildChallengeCode(cfg),
      });
    } else if (preset === 'wrong') {
      const pool = state.wrongIds.map((id) => Q_MAP.get(id)).filter(Boolean);
      if (!pool.length) {
        showToast('Bạn chưa có câu sai nào để ôn lại!');
        return;
      }
      startQuizFromPool(pool, {
        label: `Ôn câu hay sai (${pool.length} câu)`,
        code: null,
        mode: 'practice',
        count: 0,
        timeLimitMin: 0,
        shuffleQ: true,
        shuffleOpts: true,
      });
    } else if (preset === 'all') {
      const seed = randomCode(4);
      const cfg = {
        chapters: [1, 2, 3, 4, 5, 6, 7, 8, 9],
        tagFilter: 'all',
        count: 0,
        mode: 'practice',
        timeLimitMin: 0,
        shuffleQ: false,
        shuffleOpts: false,
        seed,
      };
      startQuizFromPool(QUESTIONS, {
        ...cfg,
        label: 'Làm toàn bộ 368 câu theo thứ tự',
        code: buildChallengeCode(cfg),
      });
    }
  }

  // ---- Timer ----
  function startTimer() {
    stopTimer();
    timerHandle = setInterval(() => {
      if (!session || activeView !== 'quiz') return;
      session.elapsedSec = (session.elapsedSec || 0) + 1;
      updateTimerDisplay();
      if (session.elapsedSec % 5 === 0) saveSession(session);
      if (session.timeLimitSec > 0 && session.elapsedSec >= session.timeLimitSec) {
        stopTimer();
        showToast('Hết thời gian! Hệ thống tự động nộp bài.');
        finishQuiz();
      }
    }, 1000);
  }

  function stopTimer() {
    if (timerHandle) {
      clearInterval(timerHandle);
      timerHandle = null;
    }
  }

  function updateTimerDisplay() {
    const el = $('#quizTimer');
    if (!el || !session) return;
    if (session.timeLimitSec > 0) {
      const remain = Math.max(0, session.timeLimitSec - session.elapsedSec);
      el.textContent = formatTime(remain);
      el.classList.toggle('warn', remain <= 300 && remain > 60);
      el.classList.toggle('danger', remain <= 60);
    } else {
      el.textContent = formatTime(session.elapsedSec);
      el.classList.remove('warn', 'danger');
    }
  }

  // ---- Render Home ----
  function renderHome() {
    const nameInput = $('#studentNameInput');
    if (nameInput && nameInput.value !== state.studentName) {
      nameInput.value = state.studentName;
    }

    // Resume banner
    const saved = loadSavedSession();
    const banner = $('#resumeBanner');
    if (saved && Array.isArray(saved.items) && saved.items.length > 0) {
      const answeredCount = Object.keys(saved.answers || {}).length;
      banner.style.display = 'flex';
      $('#resumeText').innerHTML = `Bạn đang làm dở <strong>${escapeHtml(saved.label)}</strong> (${answeredCount}/${saved.items.length} câu).`;
    } else {
      banner.style.display = 'none';
    }

    // Wrong badge on preset
    const wrongBtn = $('#presetWrong');
    const wrongBadge = $('#wrongCountBadge');
    const wrongCount = state.wrongIds.length;
    if (wrongBadge) {
      wrongBadge.textContent = `${wrongCount} câu`;
      wrongBadge.style.display = wrongCount > 0 ? 'inline-flex' : 'none';
    }
    if (wrongBtn) wrongBtn.disabled = wrongCount === 0;

    // Home stats strip
    const statM = $('#statMastered');
    if (statM) statM.textContent = `${state.masteredIds.length}/${QUESTIONS.length}`;
    const statW = $('#statWrong');
    if (statW) statW.textContent = String(wrongCount);
    const statB = $('#statBookmarked');
    if (statB) statB.textContent = String(state.bookmarkedIds.length);
    const statA = $('#statAttempts');
    if (statA) statA.textContent = String(state.history.length);

    // Chapters list
    const chList = $('#chapterList');
    const masteredSet = new Set(state.masteredIds);
    const selectedSet = new Set(config.chapters);

    chList.innerHTML = CHAPTERS.map((ch) => {
      const chQs = QUESTIONS.filter((q) => q.chapter === ch.id);
      const tc = chQs.filter((q) => q.tag === 'standard').length;
      const bs = chQs.length - tc;
      const mastered = chQs.filter((q) => masteredSet.has(q.id)).length;
      const pct = Math.round((mastered / chQs.length) * 100);
      const isSel = selectedSet.has(ch.id);
      const isFocus = FOCUS_CHAPTERS.has(ch.id);
      return `
        <button type="button" class="chapter-item ${isSel ? 'selected' : ''}" data-ch="${ch.id}">
          <span class="chapter-check" aria-hidden="true">
            ${isSel ? '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>' : ''}
          </span>
          <span class="chapter-info">
            <span class="chapter-name">
              Chương ${ch.id}. ${escapeHtml(ch.title)}
              ${isFocus ? '<span class="focus-tag">Trọng tâm</span>' : ''}
            </span>
            <span class="chapter-meta">
              <span>${chQs.length} câu</span>
              <span>• ${tc} TC / ${bs} BS</span>
            </span>
          </span>
          <span class="chapter-prog">
            <div class="chapter-prog-label">${mastered}/${chQs.length}</div>
            <div class="mini-bar"><span style="width:${pct}%"></span></div>
          </span>
        </button>`;
    }).join('');

    $$('.chapter-item', chList).forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = Number(btn.dataset.ch);
        const idx = config.chapters.indexOf(id);
        if (idx >= 0) config.chapters.splice(idx, 1);
        else config.chapters.push(id);
        renderHome();
      });
    });

    // Config controls sync
    $$('[data-mode]').forEach((b) => b.classList.toggle('active', b.dataset.mode === config.mode));
    $$('[data-tag]').forEach((b) => b.classList.toggle('active', b.dataset.tag === config.tagFilter));
    $$('[data-count]').forEach((b) => b.classList.toggle('active', Number(b.dataset.count) === config.count));
    $$('[data-time]').forEach((b) => b.classList.toggle('active', Number(b.dataset.time) === config.timeLimitMin));
    $('#optShuffleQ').checked = config.shuffleQ;
    $('#optShuffleOpts').checked = config.shuffleOpts;

    const matching = getMatchingQuestions(config).length;
    const actualCount = config.count === 0 ? matching : Math.min(config.count, matching);
    const startBtn = $('#startCustomBtn');
    startBtn.disabled = matching === 0;
    startBtn.textContent = matching === 0
      ? 'Hãy chọn ít nhất 1 chương'
      : `Bắt đầu làm bài (${actualCount} câu)`;
    $('#matchingCountHint').textContent = `Kho khớp: ${matching} câu`;
  }

  // ---- Render Quiz ----
  function renderQuiz() {
    if (!session) {
      setView('home');
      return;
    }
    const total = session.items.length;
    const idx = Math.max(0, Math.min(session.currentIdx, total - 1));
    session.currentIdx = idx;
    const item = session.items[idx];
    const q = Q_MAP.get(item.id);
    const ch = CH_MAP.get(q.chapter);

    const answeredCount = Object.keys(session.answers).length;
    const chosenDisp = session.answers[q.id];
    const hasAnswered = chosenDisp !== undefined;
    const isPractice = session.mode === 'practice';
    const showFeedback = isPractice && hasAnswered;
    const isFlagged = !!session.flagged[q.id];
    const isBookmarked = state.bookmarkedIds.includes(q.id);

    $('#quizModeLabel').textContent = session.label;
    $('#quizCounter').textContent = `Câu ${idx + 1} / ${total}`;
    $('#quizAnsweredInfo').textContent = `Đã làm ${answeredCount}/${total}`;
    $('#quizProgressFill').style.width = `${Math.round(((idx + 1) / total) * 100)}%`;
    updateTimerDisplay();

    // Challenge code badge
    const codeWrap = $('#quizCodeBtn');
    if (session.code) {
      codeWrap.style.display = 'inline-flex';
      codeWrap.dataset.code = session.code;
      codeWrap.textContent = `Mã đề: ${session.code}`;
    } else {
      codeWrap.style.display = 'none';
    }

    // Card
    const card = $('#questionCard');
    const correctDispIdx = item.optOrder.indexOf(q.answer);
    const optsHtml = item.optOrder.map((origIdx, dispIdx) => {
      const cls = ['opt-btn'];
      if (showFeedback) {
        if (dispIdx === correctDispIdx) cls.push('correct');
        else if (dispIdx === chosenDisp) cls.push('wrong');
      } else if (chosenDisp === dispIdx) {
        cls.push('selected');
      }
      return `
        <button type="button" class="${cls.join(' ')}" data-disp="${dispIdx}" ${showFeedback ? 'disabled' : ''}>
          <span class="opt-letter">${LETTERS[dispIdx]}</span>
          <span class="opt-content">${escapeHtml(q.options[origIdx])}</span>
        </button>`;
    }).join('');

    const hintVisible = q.hint && isPractice && !showFeedback && session.hintShown[q.id];
    const explanationVisible = showFeedback && chosenDisp !== correctDispIdx;
    const canToggleHint = q.hint && isPractice && !showFeedback;

    let feedbackHtml = '';
    if (showFeedback) {
      const isRight = chosenDisp === correctDispIdx;
      feedbackHtml = `
        <div class="feedback-line ${isRight ? 'ok' : 'bad'}">
          <span>${isRight ? '✓ Chính xác!' : `✕ Chưa đúng — Đáp án đúng là ${LETTERS[correctDispIdx]}`}</span>
          ${q.hint ? '<span class="badge badge-success">Có gợi ý giải thích</span>' : ''}
        </div>`;
    }

    card.innerHTML = `
      <div class="q-meta-row">
        <div class="q-badges">
          <span class="badge badge-primary">Chương ${q.chapter}</span>
          <span class="badge">Câu gốc #${q.number}</span>
          <span class="badge ${q.tag === 'standard' ? 'badge-accent' : ''}">${q.tag === 'standard' ? 'Tiêu chuẩn' : 'Bổ sung'}</span>
        </div>
        <div class="q-actions">
          ${canToggleHint ? `<button type="button" class="flag-btn" id="toggleHintBtn">Gợi ý (H)</button>` : ''}
          <button type="button" class="flag-btn ${isFlagged ? 'active' : ''}" id="flagQBtn" title="Đánh dấu xem lại">
            ${isFlagged ? '⚑ Đã đánh dấu' : '⚐ Đánh dấu'}
          </button>
          <button type="button" class="flag-btn ${isBookmarked ? 'active' : ''}" id="bookmarkQBtn" title="Lưu vào sổ tay ôn tập">
            ${isBookmarked ? '★ Đã lưu' : '☆ Lưu'}
          </button>
        </div>
      </div>
      <div class="q-text">${escapeHtml(q.q)}</div>
      <div class="options-list">${optsHtml}</div>
      ${feedbackHtml}
      ${hintVisible ? `<div class="hint-box"><strong>Gợi ý:</strong> ${escapeHtml(q.hint)}</div>` : ''}
      ${explanationVisible ? `<div class="hint-box" role="status"><strong>Giải thích:</strong> ${escapeHtml(getExplanation(q))}</div>` : ''}
      <div style="margin-top:12px; font-size:12px; color:var(--text-soft);">
        ${escapeHtml(ch.title)}
      </div>`;

    $$('.opt-btn', card).forEach((btn) => {
      btn.addEventListener('click', () => chooseOption(Number(btn.dataset.disp)));
    });

    const flagBtn = $('#flagQBtn', card);
    if (flagBtn) {
      flagBtn.addEventListener('click', () => {
        if (session.flagged[q.id]) delete session.flagged[q.id];
        else session.flagged[q.id] = true;
        saveSession(session);
        renderQuiz();
      });
    }

    const bmBtn = $('#bookmarkQBtn', card);
    if (bmBtn) {
      bmBtn.addEventListener('click', () => {
        toggleBookmark(q.id);
        renderQuiz();
      });
    }

    const hintBtn = $('#toggleHintBtn', card);
    if (hintBtn) {
      hintBtn.addEventListener('click', () => {
        session.hintShown[q.id] = !session.hintShown[q.id];
        renderQuiz();
      });
    }

    // Nav buttons
    $('#prevQBtn').disabled = idx === 0;
    const nextBtn = $('#nextQBtn');
    if (idx === total - 1) {
      nextBtn.textContent = 'Nộp bài';
      nextBtn.className = 'btn btn-primary';
    } else {
      nextBtn.textContent = 'Câu tiếp →';
      nextBtn.className = 'btn btn-primary';
    }

    // Palette
    const palWrap = $('#paletteWrap');
    palWrap.style.display = showPalette ? 'block' : 'none';
    $('#togglePaletteBtn').textContent = showPalette ? 'Ẩn bảng câu hỏi' : `Bảng câu hỏi (${answeredCount}/${total})`;
    if (showPalette) {
      $('#paletteGrid').innerHTML = session.items.map((it, i) => {
        const qq = Q_MAP.get(it.id);
        const ans = session.answers[it.id];
        const cls = ['pal-btn'];
        if (i === idx) cls.push('current');
        if (session.flagged[it.id]) cls.push('flagged');
        if (ans !== undefined) {
          if (isPractice) {
            cls.push(ans === it.optOrder.indexOf(qq.answer) ? 'correct' : 'wrong');
          } else {
            cls.push('answered');
          }
        }
        return `<button type="button" class="${cls.join(' ')}" data-goto="${i}">${i + 1}</button>`;
      }).join('');
      $$('#paletteGrid .pal-btn').forEach((b) => {
        b.addEventListener('click', () => {
          session.currentIdx = Number(b.dataset.goto);
          saveSession(session);
          renderQuiz();
        });
      });
    }
  }

  function chooseOption(dispIdx) {
    if (!session) return;
    const item = session.items[session.currentIdx];
    const q = Q_MAP.get(item.id);
    if (session.mode === 'practice' && session.answers[q.id] !== undefined) return;
    session.answers[q.id] = dispIdx;
    saveSession(session);
    renderQuiz();
  }

  function toggleBookmark(qId) {
    const idx = state.bookmarkedIds.indexOf(qId);
    if (idx >= 0) {
      state.bookmarkedIds.splice(idx, 1);
      showToast('Đã bỏ lưu câu hỏi');
    } else {
      state.bookmarkedIds.push(qId);
      showToast('Đã lưu vào sổ tay ôn tập');
    }
    saveState();
  }

  function requestSubmitQuiz() {
    if (!session) return;
    const total = session.items.length;
    const answered = Object.keys(session.answers).length;
    const unanswered = total - answered;
    if (unanswered > 0) {
      $('#submitConfirmText').textContent = `Bạn còn ${unanswered} câu chưa trả lời (đã làm ${answered}/${total} câu). Bạn vẫn muốn nộp bài ngay bây giờ?`;
      openModal('submitModal');
    } else {
      finishQuiz();
    }
  }

  function finishQuiz() {
    if (!session) return;
    stopTimer();
    closeAllModals();

    const total = session.items.length;
    let correct = 0;
    let unanswered = 0;
    const chapterStats = {};
    const details = [];
    const wrongSet = new Set(state.wrongIds);
    const masteredSet = new Set(state.masteredIds);

    for (const it of session.items) {
      const q = Q_MAP.get(it.id);
      const chosenDisp = session.answers[q.id];
      const correctDisp = it.optOrder.indexOf(q.answer);
      const isUnanswered = chosenDisp === undefined;
      const isCorrect = !isUnanswered && chosenDisp === correctDisp;

      if (!chapterStats[q.chapter]) chapterStats[q.chapter] = { chapter: q.chapter, total: 0, correct: 0 };
      chapterStats[q.chapter].total += 1;

      if (isUnanswered) {
        unanswered += 1;
      } else if (isCorrect) {
        correct += 1;
        chapterStats[q.chapter].correct += 1;
        wrongSet.delete(q.id);
        masteredSet.add(q.id);
      } else {
        wrongSet.add(q.id);
      }

      details.push({
        q,
        optOrder: it.optOrder,
        chosenDisp,
        correctDisp,
        isUnanswered,
        isCorrect,
        flagged: !!session.flagged[q.id],
      });
    }

    state.wrongIds = Array.from(wrongSet);
    state.masteredIds = Array.from(masteredSet);

    const score10 = Math.round((correct / total) * 100) / 10;
    const pct = Math.round((correct / total) * 100);
    const breakdown = Object.values(chapterStats).sort((a, b) => a.chapter - b.chapter);
    const weakest = breakdown.length
      ? breakdown.slice().sort((a, b) => (a.correct / a.total) - (b.correct / b.total))[0]
      : null;

    const record = {
      id: session.id,
      name: state.studentName.trim() || 'Bạn',
      label: session.label,
      code: session.code || 'TỰ DO',
      score10,
      correct,
      total,
      pct,
      elapsedSec: session.elapsedSec,
      date: Date.now(),
      weakCh: weakest && weakest.correct < weakest.total ? weakest.chapter : null,
      isFriend: false,
    };

    state.history.unshift(record);
    if (state.history.length > 60) state.history = state.history.slice(0, 60);
    saveState();

    lastResult = {
      record,
      unanswered,
      wrongCount: total - correct - unanswered,
      breakdown,
      details,
    };

    saveSession(null);
    session = null;
    reviewFilter = 'all';
    setView('results');
  }

  // ---- Share Result Text ----
  function buildShareResultText(rec) {
    // Compact importable token at the bottom
    const payload = {
      n: rec.name,
      s: rec.score10,
      c: rec.correct,
      t: rec.total,
      e: rec.elapsedSec,
      k: rec.code,
      d: rec.date,
    };
    const token = 'PLDC-SCORE:' + btoa(unescape(encodeURIComponent(JSON.stringify(payload))));
    const weakNote = rec.weakCh ? `\nChương cần ôn thêm: Chương ${rec.weakCh} (${CH_MAP.get(rec.weakCh)?.title || ''})` : '';
    const base = window.location.protocol.startsWith('http')
      ? `${window.location.origin}${window.location.pathname}`
      : 'https://htrr-ih.github.io/on-tap-pldc-hki-2026/';
    const challengeUrl = rec.code && rec.code !== 'TỰ DO' ? `${base}?code=${rec.code}` : base;
    return `Kết quả ôn tập Pháp luật đại cương (HKI 2026)
Người làm: ${rec.name}
Điểm: ${rec.score10.toFixed(1)}/10 (${rec.correct}/${rec.total} câu đúng — ${rec.pct}%)
Thời gian: ${formatTime(rec.elapsedSec)}
Mã đề: ${rec.code}${weakNote}
Làm lại cùng đề này: ${challengeUrl}

Dán mã dưới đây vào tab "Bảng điểm" để so điểm cùng nhóm:
${token}`;
  }

  function parseScoreToken(raw) {
    const m = (raw || '').match(/PLDC-SCORE:([A-Za-z0-9+/=]+)/);
    if (!m) return null;
    try {
      const json = decodeURIComponent(escape(atob(m[1])));
      const p = JSON.parse(json);
      if (typeof p.n !== 'string' || typeof p.c !== 'number' || typeof p.t !== 'number' || p.t <= 0) return null;
      return {
        id: `fr_${p.d || Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        name: p.n.slice(0, 40),
        label: `Kết quả bạn bè`,
        code: String(p.k || 'TỰ DO').slice(0, 32),
        score10: Math.round((p.c / p.t) * 100) / 10,
        correct: p.c,
        total: p.t,
        pct: Math.round((p.c / p.t) * 100),
        elapsedSec: Math.max(0, Number(p.e) || 0),
        date: Number(p.d) || Date.now(),
        isFriend: true,
      };
    } catch {
      return null;
    }
  }

  // ---- Render Results ----
  function renderResults() {
    if (!lastResult) {
      setView('home');
      return;
    }
    const { record, wrongCount, unanswered, breakdown, details } = lastResult;
    const radius = 56;
    const circ = 2 * Math.PI * radius;
    const dashOffset = circ * (1 - record.pct / 100);
    const ringColor = record.score10 >= 8 ? 'var(--success)' : record.score10 >= 5 ? 'var(--accent)' : 'var(--error)';
    const verdict = record.score10 >= 9 ? 'Xuất sắc! Vững chắc rồi!'
      : record.score10 >= 8 ? 'Rất tốt! Gần đạt mức tối đa!'
      : record.score10 >= 6.5 ? 'Khá ổn — ôn lại mấy câu sai là ngon!'
      : record.score10 >= 5 ? 'Đạt yêu cầu, cần luyện thêm trọng tâm.'
      : 'Đừng nản! Xem kỹ giải thích và làm lại nhé.';

    const retryWrongBtn = wrongCount + unanswered > 0
      ? `<button type="button" class="btn btn-primary" id="retryWrongBtn">Làm lại ${wrongCount + unanswered} câu chưa đúng</button>`
      : '';

    $('#resultHero').innerHTML = `
      <div class="score-ring-wrap">
        <svg width="132" height="132" viewBox="0 0 132 132" style="transform: rotate(-90deg);">
          <circle cx="66" cy="66" r="${radius}" fill="none" stroke="var(--surface-subtle)" stroke-width="10"/>
          <circle cx="66" cy="66" r="${radius}" fill="none" stroke="${ringColor}" stroke-width="10"
            stroke-linecap="round" stroke-dasharray="${circ.toFixed(1)}" stroke-dashoffset="${dashOffset.toFixed(1)}"/>
        </svg>
        <div class="score-ring-center">
          <div class="score-big">${record.score10.toFixed(1)}</div>
          <div class="score-scale">trên 10</div>
        </div>
      </div>
      <div class="result-info">
        <h2>${escapeHtml(verdict)}</h2>
        <div style="font-size:13.5px; color:var(--text-muted);">
          ${escapeHtml(record.name)} • ${escapeHtml(record.label)}
          ${record.code && record.code !== 'TỰ DO' ? `• Mã đề <strong class="mono">${escapeHtml(record.code)}</strong>` : ''}
        </div>
        <div class="result-stats">
          <div class="r-stat"><span class="r-stat-val" style="color:var(--success)">${record.correct}/${record.total}</span><span class="r-stat-lbl">Câu đúng (${record.pct}%)</span></div>
          <div class="r-stat"><span class="r-stat-val" style="color:var(--error)">${wrongCount}</span><span class="r-stat-lbl">Câu sai</span></div>
          ${unanswered > 0 ? `<div class="r-stat"><span class="r-stat-val" style="color:var(--text-muted)">${unanswered}</span><span class="r-stat-lbl">Bỏ trống</span></div>` : ''}
          <div class="r-stat"><span class="r-stat-val">${formatTime(record.elapsedSec)}</span><span class="r-stat-lbl">Thời gian</span></div>
        </div>
        <div class="result-actions">
          ${retryWrongBtn}
          <button type="button" class="btn btn-secondary" id="copyResultBtn">Copy kết quả gửi bạn</button>
          ${record.code && record.code !== 'TỰ DO' ? `<button type="button" class="btn btn-secondary" id="copyChallengeLinkBtn">Copy link đề này</button>` : ''}
          <button type="button" class="btn btn-secondary" id="newMockBtn">Thi đề mới</button>
          <button type="button" class="btn btn-secondary" id="backHomeBtn">Trang chủ</button>
        </div>
      </div>`;

    $('#copyResultBtn').addEventListener('click', () => {
      copyText(buildShareResultText(record), 'Đã copy kết quả! Gửi vào Zalo/Messenger cho bạn bè nhé.');
    });
    const clBtn = $('#copyChallengeLinkBtn');
    if (clBtn) {
      const base = window.location.protocol.startsWith('http')
        ? `${window.location.origin}${window.location.pathname}`
        : 'https://htrr-ih.github.io/on-tap-pldc-hki-2026/';
      clBtn.addEventListener('click', () => copyText(`${base}?code=${record.code}`, 'Đã copy link đề này để bạn bè làm chung!'));
    }
    $('#newMockBtn').addEventListener('click', () => startPreset('mock40'));
    $('#backHomeBtn').addEventListener('click', () => setView('home'));
    const rwBtn = $('#retryWrongBtn');
    if (rwBtn) {
      rwBtn.addEventListener('click', () => {
        const missedPool = details.filter((d) => !d.isCorrect).map((d) => d.q);
        startQuizFromPool(missedPool, {
          label: `Làm lại câu chưa đúng (${missedPool.length} câu)`,
          code: null,
          mode: 'practice',
          count: 0,
          timeLimitMin: 0,
          shuffleQ: true,
          shuffleOpts: true,
        });
      });
    }

    // Breakdown
    $('#breakdownGrid').innerHTML = breakdown.map((b) => {
      const ch = CH_MAP.get(b.chapter);
      const p = Math.round((b.correct / b.total) * 100);
      const col = p >= 80 ? 'var(--success)' : p >= 50 ? 'var(--accent)' : 'var(--error)';
      return `
        <div class="bd-row">
          <div class="bd-top">
            <span>C${b.chapter}. ${escapeHtml(ch ? ch.title : '')}</span>
            <span class="bd-pct">${b.correct}/${b.total} (${p}%)</span>
          </div>
          <div class="bd-bar"><span style="width:${p}%; background:${col};"></span></div>
        </div>`;
    }).join('');

    // Review filter buttons
    const counts = {
      all: details.length,
      wrong: details.filter((d) => !d.isCorrect).length,
      right: details.filter((d) => d.isCorrect).length,
      flagged: details.filter((d) => d.flagged).length,
    };
    $('#reviewFilters').innerHTML = [
      ['all', `Tất cả (${counts.all})`],
      ['wrong', `Chưa đúng (${counts.wrong})`],
      ['right', `Đúng (${counts.right})`],
      ['flagged', `Đã đánh dấu (${counts.flagged})`],
    ].map(([k, lbl]) => `<button type="button" class="chip-btn ${reviewFilter === k ? 'active' : ''}" data-rf="${k}">${lbl}</button>`).join('');
    $$('#reviewFilters .chip-btn').forEach((b) => {
      b.addEventListener('click', () => {
        reviewFilter = b.dataset.rf;
        renderResults();
      });
    });

    const filtered = details.filter((d) => {
      if (reviewFilter === 'wrong') return !d.isCorrect;
      if (reviewFilter === 'right') return d.isCorrect;
      if (reviewFilter === 'flagged') return d.flagged;
      return true;
    });

    $('#reviewList').innerHTML = filtered.length === 0
      ? `<div class="panel empty-state"><h3>Không có câu nào trong mục này</h3></div>`
      : filtered.map((d) => {
          const { q, optOrder, chosenDisp, correctDisp, isCorrect, isUnanswered } = d;
          const opts = optOrder.map((origIdx, dispIdx) => {
            const cls = ['review-opt'];
            if (dispIdx === correctDisp) cls.push('ans-correct');
            else if (dispIdx === chosenDisp) cls.push('ans-wrong');
            const mark = dispIdx === correctDisp ? ' ✓' : (dispIdx === chosenDisp ? ' (bạn chọn)' : '');
            return `<div class="${cls.join(' ')}"><span class="review-opt-key">${LETTERS[dispIdx]}.</span><span>${escapeHtml(q.options[origIdx])}${mark}</span></div>`;
          }).join('');
          return `
            <div class="review-card ${isCorrect ? 'is-right' : 'is-wrong'}">
              <div class="q-meta-row" style="margin-bottom:4px;">
                <div class="q-badges">
                  <span class="badge badge-primary">Chương ${q.chapter}</span>
                  <span class="badge">Câu #${q.number}</span>
                  <span class="badge ${isCorrect ? 'badge-success' : 'badge-error'}">${isCorrect ? 'Đúng' : isUnanswered ? 'Bỏ trống' : 'Sai'}</span>
                </div>
              </div>
              <div class="review-q">${escapeHtml(q.q)}</div>
              <div class="review-opts">${opts}</div>
              ${!isCorrect ? `<div class="hint-box" style="margin-top:10px;" role="status"><strong>Giải thích:</strong> ${escapeHtml(getExplanation(q))}</div>` : ''}
            </div>`;
        }).join('');
  }

  // ---- Render Bank ----
  function renderBank() {
    const query = normVi(bankSearch.trim());
    const wrongSet = new Set(state.wrongIds);
    const bmSet = new Set(state.bookmarkedIds);

    const matched = QUESTIONS.filter((q) => {
      if (bankChapter !== 'all' && q.chapter !== Number(bankChapter)) return false;
      if (bankTag !== 'all' && q.tag !== bankTag) return false;
      if (bankScope === 'wrong' && !wrongSet.has(q.id)) return false;
      if (bankScope === 'bookmarked' && !bmSet.has(q.id)) return false;
      if (query) {
        const hay = normVi(`${q.q} ${q.options.join(' ')} ${q.hint}`);
        if (!hay.includes(query)) return false;
      }
      return true;
    });

    $('#bankCountLabel').textContent = `Hiển thị ${Math.min(bankLimit, matched.length)} / ${matched.length} câu`;
    $('#toggleBankAnsBtn').textContent = bankHideAnswers ? 'Đang ẩn đáp án (nhấn để hiện)' : 'Ẩn đáp án để tự nhẩm';

    const slice = matched.slice(0, bankLimit);
    $('#bankList').innerHTML = slice.length === 0
      ? `<div class="panel empty-state"><h3>Không tìm thấy câu hỏi phù hợp</h3><p>Thử từ khóa khác hoặc bỏ bớt bộ lọc.</p></div>`
      : slice.map((q) => {
          const isBm = bmSet.has(q.id);
          const showAns = !bankHideAnswers || bankRevealed.has(q.id);
          const opts = q.options.map((o, i) => {
            const isAns = i === q.answer;
            const cls = (showAns && isAns) ? 'review-opt ans-correct' : 'review-opt';
            const mark = (showAns && isAns) ? ' ✓' : '';
            return `<div class="${cls}"><span class="review-opt-key">${LETTERS[i]}.</span><span>${escapeHtml(o)}${mark}</span></div>`;
          }).join('');
          const revealBtn = bankHideAnswers
            ? `<button type="button" class="btn btn-secondary btn-sm bank-reveal-btn" data-rev="${q.id}">${showAns ? 'Ẩn lại đáp án' : 'Hiện đáp án'}</button>`
            : '';
          return `
            <div class="review-card">
              <div class="q-meta-row" style="margin-bottom:4px;">
                <div class="q-badges">
                  <span class="badge badge-primary">Chương ${q.chapter}</span>
                  <span class="badge">Câu #${q.number}</span>
                  <span class="badge ${q.tag === 'standard' ? 'badge-accent' : ''}">${q.tag === 'standard' ? 'Tiêu chuẩn' : 'Bổ sung'}</span>
                  ${wrongSet.has(q.id) ? '<span class="badge badge-error">Từng làm sai</span>' : ''}
                </div>
                <button type="button" class="flag-btn ${isBm ? 'active' : ''}" data-bm="${q.id}">${isBm ? '★ Đã lưu' : '☆ Lưu'}</button>
              </div>
              <div class="review-q">${escapeHtml(q.q)}</div>
              <div class="review-opts">${opts}</div>
              ${showAns && (q.hint || wrongSet.has(q.id)) ? `<div class="hint-box" style="margin-top:10px;"><strong>Giải thích:</strong> ${escapeHtml(getExplanation(q))}</div>` : ''}
              ${revealBtn}
            </div>`;
        }).join('');

    $$('#bankList [data-bm]').forEach((btn) => {
      btn.addEventListener('click', () => {
        toggleBookmark(btn.dataset.bm);
        renderBank();
      });
    });

    $$('#bankList [data-rev]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const qid = btn.dataset.rev;
        if (bankRevealed.has(qid)) bankRevealed.delete(qid);
        else bankRevealed.add(qid);
        renderBank();
      });
    });

    const loadMoreBtn = $('#bankLoadMoreBtn');
    loadMoreBtn.style.display = matched.length > bankLimit ? 'inline-flex' : 'none';
    loadMoreBtn.textContent = `Xem thêm (${matched.length - bankLimit} câu còn lại)`;
  }

  // ---- Render History / Leaderboard ----
  function renderHistory() {
    const tbody = $('#historyBody');
    const empty = $('#historyEmpty');
    const table = $('#historyTableWrap');

    if (!state.history.length) {
      table.style.display = 'none';
      empty.style.display = 'block';
      return;
    }
    table.style.display = 'block';
    empty.style.display = 'none';

    const sorted = state.history.slice().sort((a, b) => {
      if (b.score10 !== a.score10) return b.score10 - a.score10;
      return a.elapsedSec - b.elapsedSec;
    });

    tbody.innerHTML = sorted.map((r, i) => `
      <tr>
        <td class="rank-num">#${i + 1}</td>
        <td>
          <strong>${escapeHtml(r.name)}</strong>
          ${r.isFriend ? ' <span class="badge badge-primary">Bạn bè</span>' : ''}
        </td>
        <td>
          <strong style="color:${r.score10 >= 8 ? 'var(--success)' : r.score10 >= 5 ? 'var(--accent)' : 'var(--error)'}">
            ${r.score10.toFixed(1)}/10
          </strong>
          <span style="color:var(--text-muted); font-size:12px;"> (${r.correct}/${r.total})</span>
        </td>
        <td class="mono" style="font-size:12px;">${escapeHtml(r.code || 'TỰ DO')}</td>
        <td style="font-variant-numeric:tabular-nums;">${formatTime(r.elapsedSec)}</td>
        <td style="color:var(--text-muted); font-size:12.5px; white-space:nowrap;">${formatDateShort(r.date)}</td>
      </tr>`).join('');
  }

  function exportHistoryCsv() {
    if (!state.history.length) {
      showToast('Chưa có dữ liệu điểm để xuất.');
      return;
    }
    const rows = [['Hạng', 'Tên', 'Điểm/10', 'Số câu đúng', 'Tổng câu', 'Mã đề', 'Thời gian (giây)', 'Nguồn']];
    const sorted = state.history.slice().sort((a, b) => b.score10 - a.score10 || a.elapsedSec - b.elapsedSec);
    sorted.forEach((r, i) => {
      rows.push([i + 1, r.name, r.score10, r.correct, r.total, r.code || '', r.elapsedSec, r.isFriend ? 'Bạn bè' : 'Của mình']);
    });
    const csv = '\uFEFF' + rows.map((row) => row.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'bang-diem-pldc-hki-2026.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast('Đã tải xuống bảng điểm CSV!');
  }

  // ---- Modals ----
  function openModal(id) {
    const el = $('#' + id);
    if (el) el.classList.add('open');
  }

  function closeAllModals() {
    $$('.modal-backdrop').forEach((m) => m.classList.remove('open'));
  }

  // ---- Wire Events ----
  function bindEvents() {
    // Nav
    $$('.nav-tab').forEach((tab) => tab.addEventListener('click', () => setView(tab.dataset.view)));
    $('#brandHomeBtn').addEventListener('click', () => setView('home'));

    const themeBtn = $('#themeToggle');
    if (themeBtn) {
      themeBtn.addEventListener('click', () => {
        const cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
        applyTheme(cur === 'dark' ? 'light' : 'dark');
      });
    }

    $('#shareGuideBtn').addEventListener('click', () => {
      const code = buildChallengeCode({ ...config, seed: randomCode(4) });
      const base = window.location.protocol.startsWith('http')
        ? `${window.location.origin}${window.location.pathname}`
        : 'https://htrr-ih.github.io/on-tap-pldc-hki-2026/';
      $('#shareSampleCode').value = code;
      const linkEl = $('#shareLiveLink');
      if (linkEl) linkEl.value = `${base}?code=${code}`;
      openModal('shareModal');
    });

    const copyLinkBtn = $('#copyLiveLinkBtn');
    if (copyLinkBtn) {
      copyLinkBtn.addEventListener('click', () => {
        copyText($('#shareLiveLink').value, 'Đã sao chép link! Gửi cho bạn bè làm chung nhé.');
      });
    }

    $('#copyShareCodeBtn').addEventListener('click', () => {
      copyText($('#shareSampleCode').value, 'Đã sao chép mã đề thi cùng bạn bè!');
    });

    // Student name
    $('#studentNameInput').addEventListener('input', (e) => {
      state.studentName = e.target.value;
      saveState();
    });

    // Resume / Discard
    $('#resumeBtn').addEventListener('click', () => {
      const saved = loadSavedSession();
      if (!saved) return;
      session = saved;
      setView('quiz');
      startTimer();
    });
    $('#discardSessionBtn').addEventListener('click', () => {
      saveSession(null);
      renderHome();
      showToast('Đã hủy phiên làm bài dở.');
    });

    // Presets
    $('#presetMock40').addEventListener('click', () => startPreset('mock40'));
    $('#presetFocus').addEventListener('click', () => startPreset('focus'));
    $('#presetStandard').addEventListener('click', () => startPreset('standard'));
    $('#presetWrong').addEventListener('click', () => startPreset('wrong'));
    $('#presetAll').addEventListener('click', () => startPreset('all'));

    // Chapter select all/none
    $('#selectAllChBtn').addEventListener('click', () => {
      config.chapters = [1, 2, 3, 4, 5, 6, 7, 8, 9];
      renderHome();
    });
    $('#clearAllChBtn').addEventListener('click', () => {
      config.chapters = [];
      renderHome();
    });

    // Config controls
    $$('[data-mode]').forEach((b) => b.addEventListener('click', () => {
      config.mode = b.dataset.mode;
      if (config.mode === 'exam' && config.timeLimitMin === 0) config.timeLimitMin = 45;
      if (config.mode === 'practice') config.timeLimitMin = 0;
      renderHome();
    }));
    $$('[data-tag]').forEach((b) => b.addEventListener('click', () => {
      config.tagFilter = b.dataset.tag;
      renderHome();
    }));
    $$('[data-count]').forEach((b) => b.addEventListener('click', () => {
      config.count = Number(b.dataset.count);
      renderHome();
    }));
    $$('[data-time]').forEach((b) => b.addEventListener('click', () => {
      config.timeLimitMin = Number(b.dataset.time);
      renderHome();
    }));
    $('#optShuffleQ').addEventListener('change', (e) => { config.shuffleQ = e.target.checked; });
    $('#optShuffleOpts').addEventListener('change', (e) => { config.shuffleOpts = e.target.checked; });
    $('#startCustomBtn').addEventListener('click', startCustomQuiz);

    // Challenge code input
    $('#loadCodeBtn').addEventListener('click', () => {
      const val = $('#challengeCodeInput').value;
      if (startFromChallengeCode(val)) {
        $('#challengeCodeInput').value = '';
      }
    });
    $('#challengeCodeInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') $('#loadCodeBtn').click();
    });

    // Quiz controls
    $('#exitQuizBtn').addEventListener('click', () => {
      saveSession(session);
      setView('home');
    });
    $('#quizCodeBtn').addEventListener('click', (e) => {
      const code = e.currentTarget.dataset.code;
      if (code) copyText(code, `Đã copy mã đề ${code} — gửi cho bạn bè làm chung!`);
    });
    $('#prevQBtn').addEventListener('click', () => {
      if (!session || session.currentIdx <= 0) return;
      session.currentIdx -= 1;
      saveSession(session);
      renderQuiz();
    });
    $('#nextQBtn').addEventListener('click', () => {
      if (!session) return;
      if (session.currentIdx < session.items.length - 1) {
        session.currentIdx += 1;
        saveSession(session);
        renderQuiz();
      } else {
        requestSubmitQuiz();
      }
    });
    $('#submitNowBtn').addEventListener('click', requestSubmitQuiz);
    $('#confirmSubmitBtn').addEventListener('click', finishQuiz);
    $('#togglePaletteBtn').addEventListener('click', () => {
      showPalette = !showPalette;
      renderQuiz();
    });

    // Bank controls
    const chSel = $('#bankChapterSelect');
    chSel.innerHTML = `<option value="all">Tất cả 9 chương</option>` +
      CHAPTERS.map((c) => `<option value="${c.id}">Chương ${c.id}. ${escapeHtml(c.title)} (${c.count})</option>`).join('');
    chSel.addEventListener('change', (e) => { bankChapter = e.target.value; bankLimit = 40; renderBank(); });
    $('#bankTagSelect').addEventListener('change', (e) => { bankTag = e.target.value; bankLimit = 40; renderBank(); });
    $('#bankScopeSelect').addEventListener('change', (e) => { bankScope = e.target.value; bankLimit = 40; renderBank(); });
    let searchDeb = null;
    $('#bankSearchInput').addEventListener('input', (e) => {
      clearTimeout(searchDeb);
      searchDeb = setTimeout(() => {
        bankSearch = e.target.value;
        bankLimit = 40;
        renderBank();
      }, 140);
    });
    $('#toggleBankAnsBtn').addEventListener('click', () => {
      bankHideAnswers = !bankHideAnswers;
      bankRevealed.clear();
      renderBank();
    });
    $('#bankLoadMoreBtn').addEventListener('click', () => {
      bankLimit += 40;
      renderBank();
    });

    // History controls
    $('#importScoreBtn').addEventListener('click', () => {
      const raw = $('#importScoreInput').value;
      const rec = parseScoreToken(raw);
      if (!rec) {
        showToast('Không tìm thấy mã điểm hợp lệ (bắt đầu bằng PLDC-SCORE:...).');
        return;
      }
      state.history.unshift(rec);
      saveState();
      $('#importScoreInput').value = '';
      renderHistory();
      showToast(`Đã thêm điểm của ${rec.name} (${rec.score10}/10)!`);
    });
    $('#exportCsvBtn').addEventListener('click', exportHistoryCsv);
    $('#clearHistoryBtn').addEventListener('click', () => {
      if (!state.history.length) return;
      state.history = [];
      saveState();
      renderHistory();
      showToast('Đã xóa bảng điểm và lịch sử.');
    });

    // Modal close
    $$('[data-close-modal]').forEach((b) => b.addEventListener('click', closeAllModals));
    $$('.modal-backdrop').forEach((bd) => {
      bd.addEventListener('click', (e) => {
        if (e.target === bd) closeAllModals();
      });
    });

    // Keyboard shortcuts during quiz
    document.addEventListener('keydown', (e) => {
      if (activeView !== 'quiz' || !session) return;
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
      if ($('.modal-backdrop.open')) return;

      const key = e.key.toLowerCase();
      if (['1', '2', '3', '4'].includes(key)) {
        e.preventDefault();
        chooseOption(Number(key) - 1);
      } else if (['a', 'b', 'c', 'd'].includes(key)) {
        e.preventDefault();
        chooseOption(['a', 'b', 'c', 'd'].indexOf(key));
      } else if (key === 'arrowright' || key === 'enter') {
        e.preventDefault();
        $('#nextQBtn').click();
      } else if (key === 'arrowleft') {
        e.preventDefault();
        $('#prevQBtn').click();
      } else if (key === 'f') {
        const b = $('#flagQBtn');
        if (b) b.click();
      } else if (key === 'h') {
        const b = $('#toggleHintBtn');
        if (b) b.click();
      }
    });

    // Reset progress modal
    const resetOpenBtn = $('#openResetModalBtn');
    if (resetOpenBtn) {
      resetOpenBtn.addEventListener('click', () => openModal('resetProgressModal'));
    }
    const resetConfirmBtn = $('#confirmResetProgressBtn');
    if (resetConfirmBtn) {
      resetConfirmBtn.addEventListener('click', () => {
        state.masteredIds = [];
        state.wrongIds = [];
        state.bookmarkedIds = [];
        saveState();
        closeAllModals();
        renderHome();
        showToast('Đã đặt lại tiến độ ôn tập.');
      });
    }
  }

  function clearCodeFromUrl() {
    try {
      if (window.location.search && window.history && window.history.replaceState) {
        window.history.replaceState({}, document.title, window.location.pathname);
      }
    } catch {}
  }

  function openChallengeLobby(rawCode) {
    const parsed = parseChallengeCode(rawCode);
    if (!parsed) return false;
    const pool = getMatchingQuestions(parsed);
    if (!pool.length) return false;
    const code = buildChallengeCode(parsed);
    const total = parsed.count === 0 ? pool.length : Math.min(parsed.count, pool.length);
    const chLabel = parsed.chapters.length === 9
      ? 'Tất cả 9 chương'
      : `Chương ${parsed.chapters.slice().sort((a, b) => a - b).join(', ')}`;
    const modeLabel = parsed.mode === 'exam' ? 'Thi thử (chấm khi nộp)' : 'Luyện tập (xem đáp án ngay)';
    const timeLabel = parsed.timeLimitMin > 0 ? `${parsed.timeLimitMin} phút` : 'Không giới hạn';
    const tagLabel = parsed.tagFilter === 'standard' ? 'Chỉ Tiêu chuẩn' : parsed.tagFilter === 'extra' ? 'Chỉ Bổ sung' : 'Tất cả loại câu';

    $('#lobbySummary').innerHTML = `
      <div>Mã đề: <strong class="mono">${escapeHtml(code)}</strong></div>
      <div class="lobby-meta-grid">
        <div><span>Số lượng</span><strong>${total} câu (${escapeHtml(tagLabel)})</strong></div>
        <div><span>Chế độ</span><strong>${escapeHtml(modeLabel)}</strong></div>
        <div><span>Phạm vi</span><strong>${escapeHtml(chLabel)}</strong></div>
        <div><span>Thời gian</span><strong>${escapeHtml(timeLabel)}</strong></div>
      </div>`;

    const nameEl = $('#lobbyNameInput');
    nameEl.value = state.studentName;

    const startChallenge = () => {
      state.studentName = nameEl.value.trim();
      saveState();
      closeAllModals();
      clearCodeFromUrl();
      startFromChallengeCode(code);
    };

    const dismissLobby = () => {
      closeAllModals();
      clearCodeFromUrl();
      renderHome();
    };

    $('#lobbyStartBtn').onclick = startChallenge;
    $('#lobbyCancelBtn').onclick = dismissLobby;
    $('#lobbyHomeBtn').onclick = dismissLobby;
    nameEl.onkeydown = (e) => {
      if (e.key === 'Enter') startChallenge();
    };

    renderHome();
    openModal('challengeLobbyModal');
    setTimeout(() => nameEl.focus(), 60);
    return true;
  }

  // ---- Init ----
  function init() {
    initTheme();
    bindEvents();

    // Load challenge code from URL query (?code=PLDC-...) via friendly lobby
    try {
      const params = new URLSearchParams(window.location.search);
      const code = params.get('code');
      if (code && openChallengeLobby(code)) {
        return;
      }
    } catch {}

    renderHome();
  }

  init();
})();
