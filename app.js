const STORAGE_KEY = 'spor_pwa_state_v1';
const WORKOUT_HISTORY_VISIBLE_LIMIT = 5;
const REST_PRESETS = [0, 30, 45, 60, 90, 120, 150, 180, 240];

function createDefaultState() {
  return {
    exercisePool: [],
    programs: {},
    lastPerformance: {},
    activeSession: null,
    history: [],
    keepAwake: true,
    updatedAt: 0
  };
}

function normalizeState(raw) {
  const base = createDefaultState();
  const s = raw && typeof raw === 'object' ? { ...base, ...raw } : base;
  if (!Array.isArray(s.exercisePool)) s.exercisePool = [];
  if (!s.programs || typeof s.programs !== 'object' || Array.isArray(s.programs)) s.programs = {};
  if (!s.lastPerformance || typeof s.lastPerformance !== 'object' || Array.isArray(s.lastPerformance)) s.lastPerformance = {};
  if (!Array.isArray(s.history)) s.history = [];
  if (s.activeSession && (typeof s.activeSession !== 'object' || !Array.isArray(s.activeSession.exercises))) {
    s.activeSession = null;
  }
  if (typeof s.keepAwake !== 'boolean') s.keepAwake = true;
  return s;
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? normalizeState(JSON.parse(raw)) : createDefaultState();
  } catch {
    return createDefaultState();
  }
}

let workoutState = loadState();

function saveState() {
  workoutState.updatedAt = Date.now();
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(workoutState));
  } catch {
    // ignore quota errors
  }
}

let tickerInterval = null;
let restDoneHideTimer = null;
let wakeLockSentinel = null;
let sharedAudioCtx = null;
let cachedBellWavUrl = null;
let cachedBellAudio = null;
let cachedBellSamples = null;
let draftProgramExercises = [];
let activeHistoryDetailId = null;

let numpadState = {
  exId: null,
  setId: null,
  setIdx: 0,
  activeField: 'weight',
  weight: '',
  reps: '',
  prevWeight: '',
  prevReps: ''
};

function attachDialogLightDismissFallback(dialog) {
  if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return;
  const isOutside = (e) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  let pressedOutside = false;
  dialog.addEventListener('pointerdown', (e) => { pressedOutside = isOutside(e); });
  dialog.addEventListener('pointerup', (e) => {
    if (pressedOutside && isOutside(e) && dialog.open) dialog.close();
    pressedOutside = false;
  });
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[ch]);
}

function createId(prefix = 'wk') {
  const rand = globalThis.crypto?.randomUUID?.()?.slice(0, 8) || Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

function normalizeExerciseKey(name) {
  return String(name || '').trim().toLocaleLowerCase('tr-TR');
}

function ensureExercisesInPool(names) {
  const existing = new Set(workoutState.exercisePool.map(normalizeExerciseKey));
  let changed = false;
  names.forEach(raw => {
    const clean = String(raw || '').trim();
    if (!clean) return;
    const key = normalizeExerciseKey(clean);
    if (!existing.has(key)) {
      existing.add(key);
      workoutState.exercisePool.push(clean);
      changed = true;
    }
  });
  if (changed) {
    workoutState.exercisePool.sort((a, b) => a.localeCompare(b, 'tr-TR'));
  }
}

function formatDurationClock(totalSec) {
  const safe = Math.max(0, Math.floor(totalSec || 0));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  if (h > 0) return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatDurationHuman(totalSec) {
  const mins = Math.max(1, Math.round((totalSec || 0) / 60));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h > 0 && m > 0) return `${h} sa ${m} dk`;
  if (h > 0) return `${h} sa`;
  return `${m} dk`;
}

function formatVolume(kg) {
  const num = Number(kg) || 0;
  if (num >= 10000) return `${(num / 1000).toFixed(1).replace('.', ',')} ton`;
  return `${Math.round(num).toLocaleString('tr-TR')} kg`;
}

function parseNum(val) {
  const normalized = String(val ?? '').trim().replace(',', '.');
  if (!normalized) return 0;
  const n = Number(normalized);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function formatNumberClean(num) {
  const rounded = Math.round(num * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : String(rounded);
}

// ==================== BOKSÖR RİNG ZİLİ (16-BİT PCM WAV + ASYNC WEB AUDIO) ====================

function synthesizeBoxingBellSamples(sampleRate = 44100) {
  if (cachedBellSamples && cachedBellSamples.sampleRate === sampleRate) {
    return cachedBellSamples.samples;
  }

  const durationSec = 1.9;
  const totalSamples = Math.floor(sampleRate * durationSec);
  const samples = new Float32Array(totalSamples);

  const strikeTimes = [0.0, 0.24, 0.48];
  const baseFreq = 880;
  const partials = [
    { ratio: 1.00, amp: 0.44, decay: 3.1 },
    { ratio: 1.51, amp: 0.30, decay: 4.0 },
    { ratio: 2.09, amp: 0.24, decay: 5.2 },
    { ratio: 2.78, amp: 0.18, decay: 6.8 },
    { ratio: 3.64, amp: 0.13, decay: 8.5 },
    { ratio: 4.58, amp: 0.08, decay: 11.0 }
  ];

  for (let sIdx = 0; sIdx < strikeTimes.length; sIdx++) {
    const startSample = Math.floor(strikeTimes[sIdx] * sampleRate);
    const isFinal = sIdx === strikeTimes.length - 1;
    const strikeGain = isFinal ? 1.15 : 0.96;
    const decayScale = isFinal ? 0.82 : 1.35;

    for (let i = startSample; i < totalSamples; i++) {
      const t = (i - startSample) / sampleRate;
      const attack = t < 0.003 ? (t / 0.003) : 1.0;

      let val = 0;
      if (t < 0.03) {
        val += Math.sin(2 * Math.PI * (3200 - t * 45000) * t) * Math.exp(-t * 140) * 0.45;
      }

      const shimmer = 1 + 0.06 * Math.sin(2 * Math.PI * 11 * t);
      for (let p = 0; p < partials.length; p++) {
        const part = partials[p];
        const env = Math.exp(-t * part.decay * decayScale);
        if (env < 0.0005) continue;
        val += Math.sin(2 * Math.PI * baseFreq * part.ratio * t) * part.amp * env;
      }

      samples[i] += val * attack * shimmer * strikeGain;
    }
  }

  let peak = 0;
  for (let i = 0; i < totalSamples; i++) {
    const a = Math.abs(samples[i]);
    if (a > peak) peak = a;
  }
  const norm = peak > 0 ? 0.92 / peak : 1;
  for (let i = 0; i < totalSamples; i++) {
    samples[i] = Math.tanh(samples[i] * norm * 1.15);
  }

  cachedBellSamples = { sampleRate, samples };
  return samples;
}

function buildBoxingBellWavUrl() {
  if (cachedBellWavUrl) return cachedBellWavUrl;
  const sampleRate = 44100;
  const samples = synthesizeBoxingBellSamples(sampleRate);
  const dataSize = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    offset += 2;
  }

  const blob = new Blob([buffer], { type: 'audio/wav' });
  cachedBellWavUrl = URL.createObjectURL(blob);
  return cachedBellWavUrl;
}

function primeAudioOnUserGesture() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (AudioCtx) {
      if (!sharedAudioCtx) sharedAudioCtx = new AudioCtx();
      if (sharedAudioCtx.state === 'suspended') sharedAudioCtx.resume().catch(() => {});
    }
    if (!cachedBellAudio && typeof Audio !== 'undefined') {
      cachedBellAudio = new Audio(buildBoxingBellWavUrl());
      cachedBellAudio.preload = 'auto';
      cachedBellAudio.volume = 1.0;
    }
  } catch {}
}

async function playBoxingRingBell() {
  if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
    navigator.vibrate([220, 80, 220, 80, 420]);
  }

  try {
    if (!cachedBellAudio && typeof Audio !== 'undefined') {
      cachedBellAudio = new Audio(buildBoxingBellWavUrl());
      cachedBellAudio.volume = 1.0;
    }
    if (cachedBellAudio) {
      cachedBellAudio.pause();
      cachedBellAudio.currentTime = 0;
      await cachedBellAudio.play();
      return true;
    }
  } catch {}

  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return false;
    if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') sharedAudioCtx = new AudioCtx();
    if (sharedAudioCtx.state === 'suspended') await sharedAudioCtx.resume();
    const samples = synthesizeBoxingBellSamples(sharedAudioCtx.sampleRate);
    const audioBuf = sharedAudioCtx.createBuffer(1, samples.length, sharedAudioCtx.sampleRate);
    audioBuf.copyToChannel(samples, 0);
    const src = sharedAudioCtx.createBufferSource();
    src.buffer = audioBuf;
    src.connect(sharedAudioCtx.destination);
    src.start(0);
    return true;
  } catch {
    return false;
  }
}

// ==================== SCREEN WAKE LOCK ====================

async function syncWakeLock() {
  const shouldLock = Boolean(workoutState.activeSession && workoutState.keepAwake && document.visibilityState === 'visible');

  if (!shouldLock) {
    if (wakeLockSentinel) {
      try { await wakeLockSentinel.release(); } catch {}
      wakeLockSentinel = null;
    }
    updateWakeLockButtonUi();
    return;
  }

  if (!('wakeLock' in navigator) || typeof navigator.wakeLock?.request !== 'function') {
    updateWakeLockButtonUi();
    return;
  }

  if (wakeLockSentinel && !wakeLockSentinel.released) {
    updateWakeLockButtonUi();
    return;
  }

  try {
    wakeLockSentinel = await navigator.wakeLock.request('screen');
    wakeLockSentinel.addEventListener('release', () => {
      wakeLockSentinel = null;
      updateWakeLockButtonUi();
    });
  } catch {
    wakeLockSentinel = null;
  }
  updateWakeLockButtonUi();
}

function updateWakeLockButtonUi() {
  const btn = document.getElementById('btnWorkoutWakeLock');
  const dot = document.getElementById('workoutWakeLockDot');
  const label = document.getElementById('workoutWakeLockLabel');
  if (!btn || !dot || !label) return;

  if (!('wakeLock' in navigator)) {
    btn.className = 'hidden';
    return;
  }

  const enabled = Boolean(workoutState.keepAwake);
  btn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
  if (enabled) {
    btn.className = 'min-h-[36px] px-2.5 rounded-lg border border-emerald-500/35 bg-emerald-500/15 text-emerald-300 text-[11px] font-medium transition flex items-center gap-1.5';
    dot.className = 'w-1.5 h-1.5 rounded-full bg-emerald-400';
    label.textContent = 'Ekran Açık';
  } else {
    btn.className = 'min-h-[36px] px-2.5 rounded-lg border border-stroke bg-obsidian text-subtle hover:text-zinc-200 text-[11px] font-medium transition flex items-center gap-1.5';
    dot.className = 'w-1.5 h-1.5 rounded-full bg-zinc-600';
    label.textContent = 'Ekran Normal';
  }
}

// ==================== PROGRAMLAR & ANTRENMAN AKIŞI ====================

function getAllUserPrograms() {
  return Object.values(workoutState.programs || {})
    .filter(p => p && typeof p === 'object' && p.id)
    .map(p => ({ ...p, exercises: Array.isArray(p.exercises) ? p.exercises : [] }))
    .sort((a, b) => (Number(a.createdAt || a.updatedAt) || 0) - (Number(b.createdAt || b.updatedAt) || 0));
}

function buildSessionExercisesFromProgram(programExercises) {
  return (programExercises || []).map(ex => {
    const normKey = normalizeExerciseKey(ex.name);
    const lastPerf = workoutState.lastPerformance[normKey];
    const prevSets = Array.isArray(lastPerf?.sets) ? structuredClone(lastPerf.sets) : [];
    const setCount = Math.max(1, Number(ex.defaultSets) || prevSets.length || 3);

    const sets = [];
    for (let i = 0; i < setCount; i++) {
      sets.push({ id: createId('set'), weight: '', reps: '', done: false });
    }

    return {
      id: createId('ex'),
      name: ex.name,
      note: ex.note || '',
      restSec: Number.isFinite(Number(ex.restSec)) ? Math.max(0, Number(ex.restSec)) : 90,
      prevSets,
      sets
    };
  });
}

function startOrResumeWorkout(programId) {
  primeAudioOnUserGesture();
  const prog = workoutState.programs[programId];
  if (!prog) return;

  if (workoutState.activeSession) {
    if (workoutState.activeSession.programId === prog.id) {
      window.scrollTo({ top: 0, behavior: 'smooth' });
      syncWakeLock();
      return;
    }
    const ok = window.confirm(
      `Şu an "${workoutState.activeSession.programName}" antrenmanı devam ediyor. Onu iptal edip "${prog.name}" antrenmanını başlatmak ister misin?`
    );
    if (!ok) return;
  }

  workoutState.activeSession = {
    id: createId('sess'),
    programId: prog.id,
    programName: prog.name,
    startedAt: Date.now(),
    restEndsAt: null,
    restTotalSec: 0,
    restExerciseName: '',
    exercises: buildSessionExercisesFromProgram(prog.exercises || [])
  };

  saveState();
  ensureTickerRunning();
  syncWakeLock();
  renderAll();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function startRestTimer(restSec, exerciseName) {
  const session = workoutState.activeSession;
  if (!session || restSec <= 0) return;

  session.restTotalSec = restSec;
  session.restEndsAt = Date.now() + restSec * 1000;
  session.restExerciseName = exerciseName || '';
  document.getElementById('workoutRestDoneBanner')?.classList.add('hidden');
  clearTimeout(restDoneHideTimer);

  saveState();
  updateTimersDisplay();
  ensureTickerRunning();
}

function adjustRestTimer(deltaSec) {
  const session = workoutState.activeSession;
  if (!session || !session.restEndsAt) return;
  const remainingMs = Math.max(0, session.restEndsAt - Date.now()) + deltaSec * 1000;
  if (remainingMs <= 0) {
    skipRestTimer();
    return;
  }
  session.restEndsAt = Date.now() + remainingMs;
  session.restTotalSec = Math.max(session.restTotalSec || 0, Math.ceil(remainingMs / 1000));
  saveState();
  updateTimersDisplay();
}

function skipRestTimer() {
  const session = workoutState.activeSession;
  if (!session) return;
  session.restEndsAt = null;
  session.restTotalSec = 0;
  session.restExerciseName = '';
  saveState();
  updateTimersDisplay();
}

function updateTimersDisplay() {
  const session = workoutState.activeSession;
  document.getElementById('headerLiveDot')?.classList.toggle('hidden', !session);

  if (!session) {
    stopTicker();
    return;
  }

  const now = Date.now();
  const elapsedSec = Math.max(0, Math.floor((now - (session.startedAt || now)) / 1000));
  const elapsedEl = document.getElementById('workoutElapsedDisplay');
  if (elapsedEl) elapsedEl.textContent = formatDurationClock(elapsedSec);

  const restBar = document.getElementById('workoutRestBar');
  const countdownEl = document.getElementById('workoutRestCountdown');
  const restLabelEl = document.getElementById('workoutRestExerciseLabel');
  const progressEl = document.getElementById('workoutRestProgressFill');

  if (!session.restEndsAt) {
    restBar?.classList.add('hidden');
    return;
  }

  const remainingMs = session.restEndsAt - now;
  if (remainingMs <= 0) {
    session.restEndsAt = null;
    session.restTotalSec = 0;
    session.restExerciseName = '';
    restBar?.classList.add('hidden');
    saveState();

    playBoxingRingBell();

    const doneBanner = document.getElementById('workoutRestDoneBanner');
    if (doneBanner) {
      doneBanner.classList.remove('hidden');
      clearTimeout(restDoneHideTimer);
      restDoneHideTimer = setTimeout(() => doneBanner.classList.add('hidden'), 4500);
    }
    return;
  }

  restBar?.classList.remove('hidden');
  const remSec = Math.ceil(remainingMs / 1000);
  if (countdownEl) countdownEl.textContent = formatDurationClock(remSec);
  if (restLabelEl) restLabelEl.textContent = session.restExerciseName ? `· ${session.restExerciseName}` : '';
  if (progressEl) {
    const totalMs = Math.max(1000, (session.restTotalSec || remSec) * 1000);
    const pct = Math.max(0, Math.min(100, (remainingMs / totalMs) * 100));
    progressEl.style.width = `${pct.toFixed(1)}%`;
  }
}

function ensureTickerRunning() {
  if (tickerInterval) return;
  tickerInterval = setInterval(updateTimersDisplay, 250);
}

function stopTicker() {
  if (tickerInterval) {
    clearInterval(tickerInterval);
    tickerInterval = null;
  }
}

// ==================== MOBİL SET NUMPAD ====================

function renderWorkoutNumpadDisplay() {
  const wBtn = document.getElementById('btnNumpadSelectWeight');
  const rBtn = document.getElementById('btnNumpadSelectReps');
  const wVal = document.getElementById('workoutNumpadWeightVal');
  const rVal = document.getElementById('workoutNumpadRepsVal');
  const stepsEl = document.getElementById('workoutNumpadQuickSteps');
  const dotBtn = document.getElementById('btnWorkoutNumpadDotOrClear');
  if (!wBtn || !rBtn || !wVal || !rVal || !stepsEl) return;

  const isWeight = numpadState.activeField === 'weight';
  wVal.textContent = numpadState.weight || (numpadState.prevWeight ? numpadState.prevWeight : '0');
  wVal.classList.toggle('opacity-45', !numpadState.weight);
  rVal.textContent = numpadState.reps || (numpadState.prevReps ? numpadState.prevReps : '0');
  rVal.classList.toggle('opacity-45', !numpadState.reps);

  wBtn.className = isWeight
    ? 'rounded-xl border border-white bg-elevated p-2.5 text-center transition ring-1 ring-white/20'
    : 'rounded-xl border border-stroke bg-obsidian/70 hover:bg-elevated/60 p-2.5 text-center transition';
  rBtn.className = !isWeight
    ? 'rounded-xl border border-white bg-elevated p-2.5 text-center transition ring-1 ring-white/20'
    : 'rounded-xl border border-stroke bg-obsidian/70 hover:bg-elevated/60 p-2.5 text-center transition';

  const quickSteps = isWeight
    ? [{ label: '-5', delta: -5 }, { label: '-2.5', delta: -2.5 }, { label: '+2.5', delta: 2.5 }, { label: '+5', delta: 5 }]
    : [{ label: '-2', delta: -2 }, { label: '-1', delta: -1 }, { label: '+1', delta: 1 }, { label: '+2', delta: 2 }];

  stepsEl.innerHTML = quickSteps.map(st => `
    <button type="button" data-wk-np-step="${st.delta}"
      class="min-h-[38px] rounded-lg bg-obsidian hover:bg-elevated active:bg-zinc-700 border border-stroke text-xs font-mono font-semibold text-zinc-200 transition">
      ${st.label}
    </button>
  `).join('');

  if (dotBtn) {
    if (isWeight) {
      dotBtn.textContent = '.';
      dotBtn.dataset.wkNpKey = 'dot';
      dotBtn.className = 'min-h-[52px] rounded-xl bg-elevated active:bg-zinc-700 text-xl font-semibold';
    } else {
      dotBtn.textContent = 'Temizle';
      dotBtn.dataset.wkNpKey = 'clear';
      dotBtn.className = 'min-h-[52px] rounded-xl bg-elevated active:bg-zinc-700 text-xs font-medium text-zinc-300';
    }
  }
}

function openWorkoutNumpad(exId, setId, setIdx, initialField = 'weight') {
  primeAudioOnUserGesture();
  const session = workoutState.activeSession;
  const ex = session?.exercises?.find(item => item.id === exId);
  const set = ex?.sets?.find(s => s.id === setId);
  const modal = document.getElementById('workoutNumpadModal');
  if (!ex || !set || !modal) return;

  const prev = ex.prevSets?.[setIdx] || {};
  numpadState = {
    exId,
    setId,
    setIdx,
    activeField: initialField === 'reps' ? 'reps' : 'weight',
    weight: String(set.weight || ''),
    reps: String(set.reps || ''),
    prevWeight: String(prev.weight || ''),
    prevReps: String(prev.reps || '')
  };

  document.getElementById('workoutNumpadTitle').textContent = `${ex.name} · Set ${setIdx + 1}`;
  document.getElementById('workoutNumpadSubtitle').textContent = (prev.weight || prev.reps)
    ? `Önceki: ${prev.weight || '0'} kg × ${prev.reps || '0'} tekrar`
    : 'Önceki kayıt yok';

  renderWorkoutNumpadDisplay();
  if (!modal.open) modal.showModal();
}

function applyWorkoutNumpadInput(action, value = '') {
  const field = numpadState.activeField;
  let cur = numpadState[field] || '';

  if (action === 'digit') {
    if (cur.length >= 6) return;
    if (cur === '0' && value === '0') return;
    cur = (cur === '0' && value !== '.') ? value : cur + value;
  } else if (action === 'dot') {
    if (field !== 'weight' || cur.includes('.')) return;
    cur = cur ? `${cur}.` : '0.';
  } else if (action === 'backspace') {
    cur = cur.slice(0, -1);
  } else if (action === 'clear') {
    cur = '';
  } else if (action === 'step') {
    const baseStr = cur || (field === 'weight' ? numpadState.prevWeight : numpadState.prevReps) || '0';
    const nextVal = Math.max(0, parseNum(baseStr) + Number(value));
    cur = nextVal === 0 ? '' : formatNumberClean(nextVal);
  }

  numpadState[field] = cur;
  renderWorkoutNumpadDisplay();
}

function commitWorkoutNumpad(markDone = false) {
  const session = workoutState.activeSession;
  const ex = session?.exercises?.find(item => item.id === numpadState.exId);
  const set = ex?.sets?.find(s => s.id === numpadState.setId);
  const modal = document.getElementById('workoutNumpadModal');
  if (!ex || !set) {
    if (modal?.open) modal.close();
    return;
  }

  let finalWeight = numpadState.weight.replace(/\.$/, '');
  let finalReps = numpadState.reps;
  if (markDone) {
    if (!finalWeight && numpadState.prevWeight) finalWeight = numpadState.prevWeight;
    if (!finalReps && numpadState.prevReps) finalReps = numpadState.prevReps;
  }

  set.weight = finalWeight;
  set.reps = finalReps;

  const shouldStartRest = markDone && !set.done && Number(ex.restSec) > 0;
  if (markDone) set.done = true;

  saveState();
  if (modal?.open) modal.close();
  renderActiveWorkoutView();

  if (shouldStartRest) startRestTimer(Number(ex.restSec), ex.name);
}

// ==================== TAMAMLA / İPTAL ====================

function finishActiveWorkout() {
  const session = workoutState.activeSession;
  if (!session) return;

  const totalSets = session.exercises.reduce((sum, ex) => sum + (ex.sets?.length || 0), 0);
  const completedSets = session.exercises.reduce((sum, ex) => sum + (ex.sets || []).filter(s => s.done).length, 0);

  if (totalSets > 0 && completedSets === 0) {
    if (!window.confirm('Hiçbir seti tiklemedin. Yine de antrenmanı tamamlayıp kaydetmek istiyor musun?')) return;
  }

  const finishedAt = Date.now();
  const durationSec = Math.max(1, Math.floor((finishedAt - (session.startedAt || finishedAt)) / 1000));
  let totalVolumeKg = 0;
  const historyExercises = [];

  session.exercises.forEach(ex => {
    const doneSets = (ex.sets || []).filter(s => s.done);
    const sourceSets = doneSets.length > 0
      ? doneSets
      : (ex.sets || []).filter(s => String(s.weight || '').trim() || String(s.reps || '').trim());

    const compactSets = sourceSets.map(s => {
      const wStr = String(s.weight || '').trim();
      const rStr = String(s.reps || '').trim();
      totalVolumeKg += parseNum(wStr) * parseNum(rStr);
      return { weight: wStr, reps: rStr };
    });

    if (compactSets.length > 0) {
      workoutState.lastPerformance[normalizeExerciseKey(ex.name)] = {
        sets: compactSets,
        updatedAt: finishedAt
      };
      historyExercises.push({ name: ex.name, sets: compactSets });
    }
  });

  const existingProgram = workoutState.programs[session.programId];
  if (existingProgram && (!existingProgram.exercises || existingProgram.exercises.length === 0) && session.exercises.length > 0) {
    existingProgram.exercises = session.exercises.map(ex => ({
      id: createId('pex'),
      name: ex.name,
      note: ex.note || '',
      defaultSets: Math.max(1, ex.sets?.length || 3),
      restSec: Number.isFinite(Number(ex.restSec)) ? Number(ex.restSec) : 90
    }));
    existingProgram.updatedAt = finishedAt;
  }

  ensureExercisesInPool(session.exercises.map(ex => ex.name));

  workoutState.history.unshift({
    id: session.id,
    programId: session.programId,
    programName: session.programName,
    startedAt: session.startedAt,
    finishedAt,
    durationSec,
    totalSets,
    completedSets,
    totalVolumeKg: Math.round(totalVolumeKg),
    exercises: historyExercises
  });
  if (workoutState.history.length > 200) workoutState.history = workoutState.history.slice(0, 200);

  workoutState.activeSession = null;
  stopTicker();
  syncWakeLock();
  saveState();
  renderAll();
}

function cancelActiveWorkout() {
  if (!workoutState.activeSession) return;
  if (!window.confirm(`"${workoutState.activeSession.programName}" antrenmanı iptal edilsin mi? Girilen setler kaydedilmeyecek.`)) return;
  workoutState.activeSession = null;
  stopTicker();
  syncWakeLock();
  saveState();
  renderAll();
}

// ==================== RENDERING ====================

function renderExercisePoolDatalist() {
  const dl = document.getElementById('workoutExercisePoolList');
  if (dl) dl.innerHTML = workoutState.exercisePool.map(name => `<option value="${escapeHtml(name)}"></option>`).join('');
  const badge = document.getElementById('workoutPoolCountBadge');
  if (badge) badge.textContent = `${workoutState.exercisePool.length} hareket`;
}

function renderActiveWorkoutView() {
  const activeContainer = document.getElementById('workoutActiveContainer');
  const titleEl = document.getElementById('workoutActiveTitle');
  const progressEl = document.getElementById('workoutActiveProgressText');
  const exListEl = document.getElementById('workoutActiveExercises');
  if (!activeContainer || !exListEl) return;

  const session = workoutState.activeSession;
  if (!session) {
    activeContainer.classList.add('hidden');
    return;
  }

  activeContainer.classList.remove('hidden');
  if (titleEl) titleEl.textContent = session.programName;

  const totalSets = session.exercises.reduce((s, ex) => s + (ex.sets?.length || 0), 0);
  const doneSets = session.exercises.reduce((s, ex) => s + (ex.sets || []).filter(st => st.done).length, 0);
  if (progressEl) progressEl.textContent = `${doneSets} / ${totalSets} set`;

  updateWakeLockButtonUi();
  updateTimersDisplay();

  if (!session.exercises.length) {
    exListEl.innerHTML = `
      <div class="rounded-xl bg-surface border border-dashed border-zinc-700 p-6 text-center space-y-2">
        <div class="text-sm font-medium text-zinc-200">Bu programda henüz hareket yok</div>
        <p class="text-xs text-subtle">Aşağıdan "+ Antrenmana Hareket Ekle" ile hemen hareket ekleyip başlayabilirsin.</p>
      </div>
    `;
    return;
  }

  exListEl.innerHTML = session.exercises.map((ex, exIdx) => {
    const restOptions = REST_PRESETS.map(sec => {
      const label = sec === 0 ? 'Dinlenme: Kapalı' : `⏱ ${sec} sn`;
      return `<option value="${sec}" ${Number(ex.restSec) === sec ? 'selected' : ''}>${label}</option>`;
    }).join('');

    const setsHtml = (ex.sets || []).map((set, sIdx) => {
      const prev = ex.prevSets?.[sIdx];
      const hasPrev = Boolean(prev && (prev.weight || prev.reps));
      const prevText = hasPrev ? `${prev.weight || '0'} × ${prev.reps || '0'}` : '—';
      const rowCls = set.done ? 'bg-emerald-950/35 border-emerald-500/35' : 'bg-obsidian/80 border-stroke/80';
      const weightDisplay = set.weight ? set.weight : (prev?.weight || '0');
      const repsDisplay = set.reps ? set.reps : (prev?.reps || '0');

      return `
        <div class="grid grid-cols-[2.2rem_minmax(0,1fr)_4.6rem_4.2rem_2.7rem] sm:grid-cols-[2.6rem_minmax(0,1fr)_5.6rem_5rem_2.9rem] items-center gap-1.5 sm:gap-2 p-2 rounded-lg border transition ${rowCls}">
          <button type="button" data-wk-remove-set data-ex-id="${escapeHtml(ex.id)}" data-set-id="${escapeHtml(set.id)}" title="Seti sil"
            class="min-h-[40px] rounded-md text-xs font-mono font-semibold text-subtle hover:text-rose-300 hover:bg-rose-500/10 transition flex items-center justify-center">
            ${sIdx + 1}
          </button>

          <button type="button" data-wk-copy-prev data-ex-id="${escapeHtml(ex.id)}" data-set-id="${escapeHtml(set.id)}" data-set-idx="${sIdx}"
            ${!hasPrev ? 'disabled' : ''} title="${hasPrev ? 'Önceki değerleri kopyala' : 'Önceki kayıt yok'}"
            class="min-h-[40px] px-1.5 rounded-md text-left text-xs font-mono truncate ${hasPrev ? 'text-zinc-400 hover:text-white hover:bg-elevated cursor-pointer' : 'text-zinc-600 cursor-default'} transition">
            ${escapeHtml(prevText)}
          </button>

          <button type="button" data-wk-open-numpad="weight" data-ex-id="${escapeHtml(ex.id)}" data-set-id="${escapeHtml(set.id)}" data-set-idx="${sIdx}"
            aria-label="Ağırlık (kg) gir"
            class="w-full min-h-[40px] px-2 rounded-lg bg-surface hover:bg-elevated border border-stroke text-center text-sm font-mono tabular-nums transition ${set.weight ? 'text-white font-semibold' : 'text-zinc-500'}">
            ${escapeHtml(weightDisplay)}
          </button>

          <button type="button" data-wk-open-numpad="reps" data-ex-id="${escapeHtml(ex.id)}" data-set-id="${escapeHtml(set.id)}" data-set-idx="${sIdx}"
            aria-label="Tekrar sayısı gir"
            class="w-full min-h-[40px] px-2 rounded-lg bg-surface hover:bg-elevated border border-stroke text-center text-sm font-mono tabular-nums transition ${set.reps ? 'text-white font-semibold' : 'text-zinc-500'}">
            ${escapeHtml(repsDisplay)}
          </button>

          <button type="button" data-wk-toggle-set data-ex-id="${escapeHtml(ex.id)}" data-set-id="${escapeHtml(set.id)}" data-set-idx="${sIdx}"
            aria-pressed="${set.done ? 'true' : 'false'}" aria-label="Seti tamamla"
            class="min-h-[40px] rounded-lg border text-sm font-bold transition flex items-center justify-center ${set.done ? 'bg-emerald-400 border-emerald-300 text-zinc-950' : 'bg-surface hover:bg-elevated border-stroke text-subtle hover:text-white'}">
            ✓
          </button>
        </div>
      `;
    }).join('');

    return `
      <div class="bg-surface rounded-xl border border-stroke p-3.5 sm:p-4 space-y-3">
        <div class="flex flex-wrap items-start justify-between gap-2">
          <div class="min-w-0 flex-1">
            <h3 class="font-display font-semibold text-sm sm:text-base text-white truncate">${exIdx + 1}. ${escapeHtml(ex.name)}</h3>
            ${ex.note ? `<p class="text-[11px] text-zinc-400 italic mt-0.5 leading-snug">${escapeHtml(ex.note)}</p>` : ''}
          </div>
          <div class="flex items-center gap-1.5 shrink-0">
            <select data-wk-ex-rest="${escapeHtml(ex.id)}" aria-label="Dinlenme süresi"
              class="min-h-[30px] px-2 rounded-lg bg-obsidian border border-stroke text-[11px] font-mono text-zinc-300 focus:outline-none focus:border-zinc-500">
              ${restOptions}
            </select>
            <button type="button" data-wk-remove-ex="${escapeHtml(ex.id)}" title="Hareketi çıkar"
              class="min-h-[30px] px-2 rounded-lg bg-obsidian hover:bg-rose-500/15 border border-stroke hover:border-rose-500/30 text-xs text-subtle hover:text-rose-300 transition">✕</button>
          </div>
        </div>

        <div class="grid grid-cols-[2.2rem_minmax(0,1fr)_4.6rem_4.2rem_2.7rem] sm:grid-cols-[2.6rem_minmax(0,1fr)_5.6rem_5rem_2.9rem] gap-1.5 sm:gap-2 px-2 text-[10px] font-mono uppercase tracking-wider text-subtle">
          <span class="text-center">Set</span>
          <span>Önceki</span>
          <span class="text-center">KG</span>
          <span class="text-center">Tekrar</span>
          <span class="text-center">✓</span>
        </div>

        <div class="space-y-1.5">${setsHtml}</div>

        <button type="button" data-wk-add-set="${escapeHtml(ex.id)}"
          class="w-full min-h-[36px] rounded-lg bg-obsidian/75 hover:bg-elevated border border-stroke text-xs font-medium text-zinc-300 hover:text-white transition">
          + Set Ekle
        </button>
      </div>
    `;
  }).join('');
}

function renderStatsGrid() {
  const container = document.getElementById('workoutStatsGrid');
  if (!container) return;

  const history = workoutState.history || [];
  const now = Date.now();
  const weekAgo = now - 7 * 86400000;
  const monthAgo = now - 30 * 86400000;

  const totalCount = history.length;
  const weekCount = history.filter(h => (h.finishedAt || 0) >= weekAgo).length;
  const monthVol = history.filter(h => (h.finishedAt || 0) >= monthAgo).reduce((sum, h) => sum + (Number(h.totalVolumeKg) || 0), 0);
  const avgSec = totalCount > 0 ? Math.round(history.reduce((sum, h) => sum + (Number(h.durationSec) || 0), 0) / totalCount) : 0;

  const cards = [
    { label: 'Toplam Antrenman', value: `${totalCount}`, accent: 'text-white' },
    { label: 'Son 7 Gün', value: `${weekCount} antrenman`, accent: 'text-emerald-300' },
    { label: 'Son 30 Gün Hacim', value: formatVolume(monthVol), accent: 'text-sky-300' },
    { label: 'Ortalama Süre', value: totalCount ? formatDurationHuman(avgSec) : '—', accent: 'text-zinc-200' }
  ];

  container.innerHTML = cards.map(c => `
    <div class="rounded-xl bg-surface border border-stroke p-3.5">
      <div class="text-[11px] font-mono text-subtle">${c.label}</div>
      <div class="text-base sm:text-lg font-display font-bold mt-1 tabular-nums ${c.accent}">${c.value}</div>
    </div>
  `).join('');
}

function renderProgramsGrid() {
  const container = document.getElementById('workoutProgramsGrid');
  if (!container) return;

  const programs = getAllUserPrograms();
  const active = workoutState.activeSession;

  if (!programs.length) {
    container.innerHTML = `
      <div class="md:col-span-2 rounded-xl bg-obsidian/60 border border-dashed border-zinc-700 p-6 text-center space-y-2">
        <div class="text-sm font-medium text-zinc-200">Henüz program eklemedin</div>
        <p class="text-xs text-subtle">Yukarıdan "+ Program Ekle" diyerek Push, Pull, Legs gibi kendi antrenman programlarını oluşturabilirsin.</p>
      </div>
    `;
    return;
  }

  container.innerHTML = programs.map(prog => {
    const isThisActive = Boolean(active && active.programId === prog.id);
    const exPreview = prog.exercises.length > 0
      ? prog.exercises.slice(0, 4).map(ex => `
          <div class="flex items-center justify-between gap-2 text-xs text-zinc-300">
            <span class="truncate">• ${escapeHtml(ex.name)}</span>
            <span class="text-[10px] font-mono text-subtle shrink-0">${ex.defaultSets || 3}× · ${ex.restSec ?? 90}s</span>
          </div>
        `).join('') + (prog.exercises.length > 4 ? `<div class="text-[11px] font-mono text-subtle">+${prog.exercises.length - 4} hareket daha</div>` : '')
      : '<div class="text-xs text-subtle italic">Henüz hareket eklenmedi — "Düzenle" ile ekle.</div>';

    return `
      <div class="rounded-xl bg-obsidian/70 border ${isThisActive ? 'border-emerald-400/60 ring-1 ring-emerald-400/20' : 'border-stroke'} p-4 flex flex-col justify-between gap-3.5">
        <div class="space-y-2.5">
          <div class="flex items-center justify-between gap-2">
            <h3 class="font-display font-semibold text-sm sm:text-base text-white truncate">${escapeHtml(prog.name)}</h3>
            <span class="text-[10px] font-mono text-subtle shrink-0">${prog.exercises.length} hareket</span>
          </div>
          <div class="space-y-1">${exPreview}</div>
        </div>
        <div class="flex items-center gap-2 pt-1">
          <button type="button" data-open-program-edit="${escapeHtml(prog.id)}"
            class="min-h-[36px] px-3 rounded-lg bg-elevated hover:bg-zinc-700 border border-stroke text-xs font-medium text-zinc-200 transition">
            Düzenle
          </button>
          <button type="button" data-start-program-id="${escapeHtml(prog.id)}"
            class="flex-1 min-h-[36px] px-3 rounded-lg text-xs font-semibold transition ${isThisActive ? 'bg-amber-400 hover:bg-amber-300 text-zinc-950' : 'bg-white hover:bg-zinc-200 text-zinc-950'}">
            ${isThisActive ? 'Devam Et' : 'Başlat'}
          </button>
        </div>
      </div>
    `;
  }).join('');
}

function renderHistoryRowHtml(item) {
  const dt = new Intl.DateTimeFormat('tr-TR', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  }).format(new Date(item.finishedAt || item.startedAt || Date.now()));

  return `
    <button type="button" data-wk-history-open="${escapeHtml(item.id)}"
      class="w-full text-left flex items-center justify-between gap-3 rounded-lg bg-obsidian/70 hover:bg-elevated border border-stroke/80 px-3.5 py-2.5 transition">
      <div class="min-w-0">
        <div class="text-sm font-semibold text-white truncate">${escapeHtml(item.programName)}</div>
        <div class="text-[11px] font-mono text-subtle mt-0.5 truncate">
          ${escapeHtml(dt)} · ${formatDurationHuman(item.durationSec)} · ${item.completedSets || 0} set
        </div>
      </div>
      <div class="text-right shrink-0">
        <div class="text-xs font-mono font-semibold text-emerald-300 tabular-nums">${formatVolume(item.totalVolumeKg)}</div>
        <div class="text-[10px] text-subtle">Detay →</div>
      </div>
    </button>
  `;
}

function renderHistoryList() {
  const listEl = document.getElementById('workoutHistoryList');
  const countBadge = document.getElementById('workoutHistoryCountBadge');
  const moreWrap = document.getElementById('workoutHistoryMoreWrap');
  const moreLabel = document.getElementById('btnOpenAllWorkoutHistoryLabel');
  if (!listEl) return;

  const history = workoutState.history || [];
  if (countBadge) countBadge.textContent = `${history.length} kayıt`;

  const visible = history.slice(0, WORKOUT_HISTORY_VISIBLE_LIMIT);
  const hiddenCount = history.length - visible.length;

  if (moreWrap) {
    moreWrap.classList.toggle('hidden', hiddenCount <= 0);
    if (moreLabel && hiddenCount > 0) moreLabel.textContent = `+${hiddenCount} daha göster (Tümü)`;
  }

  listEl.innerHTML = history.length
    ? visible.map(renderHistoryRowHtml).join('')
    : '<p class="py-4 text-center text-xs text-subtle">Henüz tamamlanmış antrenman yok.</p>';

  if (document.getElementById('workoutAllHistoryModal')?.open) renderAllHistoryModalBody();
}

function renderAllHistoryModalBody() {
  const body = document.getElementById('workoutAllHistoryBody');
  const badge = document.getElementById('workoutAllHistoryCountBadge');
  const history = workoutState.history || [];
  if (badge) badge.textContent = `${history.length} kayıt`;
  if (body) {
    body.innerHTML = history.length
      ? history.map(renderHistoryRowHtml).join('')
      : '<p class="py-6 text-center text-xs text-subtle">Henüz geçmiş antrenman yok.</p>';
  }
}

function openHistoryDetailModal(historyId) {
  const item = (workoutState.history || []).find(h => h.id === historyId);
  const modal = document.getElementById('workoutHistoryDetailModal');
  if (!item || !modal) return;

  activeHistoryDetailId = item.id;
  const dt = new Intl.DateTimeFormat('tr-TR', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  }).format(new Date(item.finishedAt || item.startedAt || Date.now()));

  document.getElementById('workoutHistoryDetailDate').textContent = `${dt} · ${formatDurationHuman(item.durationSec)} · ${formatVolume(item.totalVolumeKg)}`;
  document.getElementById('workoutHistoryDetailTitle').textContent = item.programName;

  const body = document.getElementById('workoutHistoryDetailBody');
  if (body) {
    body.innerHTML = item.exercises?.length
      ? item.exercises.map(ex => `
          <div class="rounded-lg bg-obsidian/75 border border-stroke p-3 space-y-1.5">
            <div class="text-xs font-semibold text-white">${escapeHtml(ex.name)}</div>
            <div class="space-y-1">
              ${(ex.sets || []).map((s, idx) => `
                <div class="flex items-center justify-between text-xs font-mono text-zinc-300">
                  <span class="text-subtle">Set ${idx + 1}</span>
                  <span>${escapeHtml(s.weight || '0')} kg × ${escapeHtml(s.reps || '0')} tekrar</span>
                </div>
              `).join('')}
            </div>
          </div>
        `).join('')
      : '<p class="text-xs text-subtle">Bu antrenman için set detayı kaydedilmemiş.</p>';
  }

  if (!modal.open) modal.showModal();
}

// ==================== PROGRAM EDİTÖRÜ ====================

function renderProgramEditorRows() {
  const container = document.getElementById('workoutProgramExercisesEditor');
  const poolWrap = document.getElementById('workoutPoolQuickPickWrap');
  const poolList = document.getElementById('workoutPoolQuickPickList');
  if (!container) return;

  if (poolWrap && poolList) {
    if (workoutState.exercisePool.length === 0) {
      poolWrap.classList.add('hidden');
    } else {
      poolWrap.classList.remove('hidden');
      const usedKeys = new Set(draftProgramExercises.map(e => normalizeExerciseKey(e.name)));
      poolList.innerHTML = workoutState.exercisePool.map(name => {
        const alreadyIn = usedKeys.has(normalizeExerciseKey(name));
        return `
          <button type="button" data-pool-quick-add="${escapeHtml(name)}"
            class="min-h-[28px] px-2.5 rounded-full border text-[11px] transition ${alreadyIn ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300' : 'bg-surface hover:bg-elevated border-stroke text-zinc-300'}">
            + ${escapeHtml(name)}
          </button>
        `;
      }).join('');
    }
  }

  if (!draftProgramExercises.length) {
    container.innerHTML = `
      <div class="rounded-xl bg-obsidian/55 border border-dashed border-zinc-700 p-5 text-center text-xs text-subtle">
        Henüz hareket yok. Aşağıdan "+ Yeni Hareket Satırı Ekle" veya yukarıdaki havuzdan tek tıkla ekle.
      </div>
    `;
    return;
  }

  container.innerHTML = draftProgramExercises.map((ex, idx) => `
    <div class="rounded-xl bg-obsidian/75 border border-stroke p-3 space-y-2.5">
      <div class="flex items-center justify-between gap-2">
        <span class="text-[11px] font-mono text-subtle">#${idx + 1}</span>
        <div class="flex items-center gap-1">
          <button type="button" data-prog-ex-move="up" data-prog-ex-idx="${idx}" ${idx === 0 ? 'disabled' : ''}
            class="min-h-[26px] px-2 rounded bg-surface hover:bg-elevated border border-stroke text-[11px] text-zinc-300 disabled:opacity-30">↑</button>
          <button type="button" data-prog-ex-move="down" data-prog-ex-idx="${idx}" ${idx === draftProgramExercises.length - 1 ? 'disabled' : ''}
            class="min-h-[26px] px-2 rounded bg-surface hover:bg-elevated border border-stroke text-[11px] text-zinc-300 disabled:opacity-30">↓</button>
          <button type="button" data-prog-ex-remove="${escapeHtml(ex.id)}"
            class="min-h-[26px] px-2 rounded bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/25 text-[11px] text-rose-300">Sil</button>
        </div>
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-12 gap-2">
        <label class="sm:col-span-6 block text-[11px] text-zinc-400">Hareket Adı
          <input type="text" list="workoutExercisePoolList" data-prog-ex-field="name" data-prog-ex-id="${escapeHtml(ex.id)}"
            value="${escapeHtml(ex.name || '')}" placeholder="Örn: Incline Dumbbell Press"
            class="mt-1 w-full min-h-[38px] px-2.5 rounded-lg bg-surface border border-stroke text-xs text-white placeholder-zinc-600 focus:outline-none focus:border-zinc-500" />
        </label>
        <label class="sm:col-span-3 block text-[11px] text-zinc-400">Set Sayısı
          <input type="number" min="1" max="15" data-prog-ex-field="defaultSets" data-prog-ex-id="${escapeHtml(ex.id)}"
            value="${escapeHtml(ex.defaultSets ?? 3)}"
            class="mt-1 w-full min-h-[38px] px-2.5 rounded-lg bg-surface border border-stroke text-xs font-mono text-white focus:outline-none focus:border-zinc-500" />
        </label>
        <label class="sm:col-span-3 block text-[11px] text-zinc-400">Dinlenme (sn)
          <input type="number" min="0" max="600" step="15" data-prog-ex-field="restSec" data-prog-ex-id="${escapeHtml(ex.id)}"
            value="${escapeHtml(ex.restSec ?? 90)}"
            class="mt-1 w-full min-h-[38px] px-2.5 rounded-lg bg-surface border border-stroke text-xs font-mono text-white focus:outline-none focus:border-zinc-500" />
        </label>
      </div>

      <label class="block text-[11px] text-zinc-400">Programa Özgü Açıklama / Not (İsteğe bağlı)
        <input type="text" data-prog-ex-field="note" data-prog-ex-id="${escapeHtml(ex.id)}"
          value="${escapeHtml(ex.note || '')}" placeholder="Örn: 30° sehpa, kontrollü negatif"
          class="mt-1 w-full min-h-[36px] px-2.5 rounded-lg bg-surface border border-stroke text-xs text-zinc-200 placeholder-zinc-600 focus:outline-none focus:border-zinc-500" />
      </label>
    </div>
  `).join('');
}

function openWorkoutProgramModal(programId = null) {
  const modal = document.getElementById('workoutProgramModal');
  const titleEl = document.getElementById('workoutProgramModalTitle');
  const idInput = document.getElementById('workoutProgramIdInput');
  const nameInput = document.getElementById('workoutProgramNameInput');
  const delBtn = document.getElementById('btnDeleteWorkoutProgram');
  if (!modal || !idInput || !nameInput) return;

  const existing = programId ? workoutState.programs[programId] : null;
  if (existing) {
    titleEl.textContent = `${existing.name} — Düzenle`;
    idInput.value = existing.id;
    nameInput.value = existing.name || '';
    delBtn?.classList.remove('hidden');
    draftProgramExercises = (existing.exercises || []).map(ex => ({
      id: ex.id || createId('pex'),
      name: ex.name || '',
      note: ex.note || '',
      defaultSets: Math.max(1, Number(ex.defaultSets) || 3),
      restSec: Number.isFinite(Number(ex.restSec)) ? Number(ex.restSec) : 90
    }));
  } else {
    titleEl.textContent = 'Yeni Spor Programı';
    idInput.value = '';
    nameInput.value = '';
    delBtn?.classList.add('hidden');
    draftProgramExercises = [{ id: createId('pex'), name: '', note: '', defaultSets: 3, restSec: 90 }];
  }

  renderExercisePoolDatalist();
  renderProgramEditorRows();
  if (!modal.open) modal.showModal();
  if (!existing) setTimeout(() => nameInput.focus(), 20);
}

function saveDraftProgram() {
  const modal = document.getElementById('workoutProgramModal');
  const idInput = document.getElementById('workoutProgramIdInput');
  const nameInput = document.getElementById('workoutProgramNameInput');

  const name = nameInput?.value.trim() || '';
  if (!name) {
    nameInput?.focus();
    return;
  }

  const existingId = idInput?.value.trim();
  const programId = existingId || createId('prog');
  const now = Date.now();
  const cleanedExercises = draftProgramExercises
    .map(ex => ({
      id: ex.id || createId('pex'),
      name: String(ex.name || '').trim(),
      note: String(ex.note || '').trim(),
      defaultSets: Math.max(1, Math.min(15, Number(ex.defaultSets) || 3)),
      restSec: Math.max(0, Math.min(600, Number(ex.restSec) || 0))
    }))
    .filter(ex => ex.name.length > 0);

  workoutState.programs[programId] = {
    id: programId,
    name,
    exercises: cleanedExercises,
    createdAt: workoutState.programs[programId]?.createdAt || now,
    updatedAt: now
  };

  ensureExercisesInPool(cleanedExercises.map(e => e.name));

  if (workoutState.activeSession && workoutState.activeSession.programId === programId && workoutState.activeSession.exercises.length === 0 && cleanedExercises.length > 0) {
    workoutState.activeSession.exercises = buildSessionExercisesFromProgram(cleanedExercises);
  }

  saveState();
  if (modal?.open) modal.close();
  renderAll();
}

function renderAll() {
  renderExercisePoolDatalist();
  renderActiveWorkoutView();
  renderStatsGrid();
  renderProgramsGrid();
  renderHistoryList();
  updateTimersDisplay();
}

// ==================== MARKDOWN PROGRAM IMPORTER ====================

const WORKOUT_MD_TEMPLATE = `## Push Day
- Bench Press | 4 | 120 | Kontrollü iniş, göğse değdir
- Incline Dumbbell Press | 3 | 90 | 30° sehpa
- Cable Fly | 3 | 60
- Lateral Raise | 4 | 60
- Triceps Pushdown | 3 | 60 | Dirsekler sabit

## Pull Day
- Lat Pulldown | 4 | 90 | Geniş tutuş
- Seated Cable Row | 3 | 90
- Rear Delt Fly | 3 | 60
- Dumbbell Curl | 3 | 60`;

const WORKOUT_AI_PROMPT = `Aşağıdaki Markdown formatına birebir uyarak benim spor / antrenman programlarımı hazırla.

Kurallar:
- Yanıt olarak yalnızca Markdown çıktısı ver (ekstra sohbet metni yazma).
- Her programı \`## Program Adı\` başlığıyla başlat (birden fazla program yazabilirsin).
- Her hareket satırı şu formatta olsun: \`- Hareket Adı | Set | Dinlenme_sn | Opsiyonel Not\`
- \`Set\`: sadece sayı (ör. \`4\`) veya tekrar hedefiyle birlikte \`4x8-10\` yazabilirsin.
- \`Dinlenme_sn\`: saniye cinsinden sayı (ör. \`60\`, \`90\`, \`120\`; dinlenme yoksa \`0\`).
- \`Opsiyonel Not\`: tamamen isteğe bağlıdır (açı, tempo, tekrar hedefi, form ipucu vb.); not yoksa 4. sütunu yazma.

Format Şablonu:
\`\`\`markdown
${WORKOUT_MD_TEMPLATE}
\`\`\``;

function copyWorkoutTextWithFeedback(text, btn, doneLabel) {
  const original = btn?.textContent || '';
  const finish = () => {
    if (!btn) return;
    btn.textContent = doneLabel;
    setTimeout(() => {
      btn.textContent = original;
    }, 1800);
  };
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(finish).catch(() => {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      finish();
    });
  }
}

function parseSetsToken(raw) {
  const clean = String(raw || '').trim();
  if (!clean) return { defaultSets: 3, repHint: '' };
  const xMatch = clean.match(/^(\d+)\s*[x×]\s*([0-9]+(?:\s*[-–]\s*[0-9]+)?(?:\s*\+)?)/i);
  if (xMatch) {
    const sets = Math.max(1, Math.min(15, Number(xMatch[1]) || 3));
    const repText = xMatch[2].replace(/\s+/g, '').replace('–', '-');
    return { defaultSets: sets, repHint: `${repText} tekrar` };
  }
  const numMatch = clean.match(/(\d+)/);
  if (numMatch) {
    return { defaultSets: Math.max(1, Math.min(15, Number(numMatch[1]) || 3)), repHint: '' };
  }
  return { defaultSets: 3, repHint: '' };
}

function parseRestSecondsToken(raw) {
  const clean = String(raw || '').trim().toLocaleLowerCase('tr-TR');
  if (!clean) return 90;
  if (/^(?:yok|kapalı|kapali|none|off|-)$/i.test(clean)) return 0;
  const clockMatch = clean.match(/^(\d{1,2})\s*:\s*(\d{2})$/);
  if (clockMatch) {
    const sec = Number(clockMatch[1]) * 60 + Number(clockMatch[2]);
    return Math.max(0, Math.min(600, sec));
  }
  const minMatch = clean.match(/^(\d+(?:[.,]\d+)?)\s*(?:dk|dakika|m|min)\b/);
  if (minMatch) {
    const sec = Math.round(parseFloat(minMatch[1].replace(',', '.')) * 60);
    return Math.max(0, Math.min(600, sec));
  }
  const numMatch = clean.match(/(\d+)/);
  if (numMatch) {
    return Math.max(0, Math.min(600, Number(numMatch[1])));
  }
  return 90;
}

function parseWorkoutProgramsMarkdown(rawInput) {
  let text = String(rawInput || '').trim();
  if (!text) return [];
  const fenced = text.match(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/i);
  if (fenced) text = fenced[1].trim();

  const programsMap = new Map();
  let current = null;

  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line === '```') continue;

    const headingMatch = line.match(/^#{1,3}\s+(.+)$/);
    if (headingMatch) {
      const name = headingMatch[1].replace(/^\*\*(.+)\*\*$/, '$1').trim();
      if (!name) continue;
      const key = normalizeExerciseKey(name);
      if (programsMap.has(key)) {
        current = programsMap.get(key);
      } else {
        current = { name, key, exercises: [] };
        programsMap.set(key, current);
      }
      continue;
    }

    if (!current) continue;

    const bulletMatch = line.match(/^(?:[-*•]|\d+[.)])\s+(.+)$/);
    if (!bulletMatch) continue;
    let body = bulletMatch[1].replace(/^\[[ xX]\]\s*/, '').trim();
    if (!body) continue;

    const parts = body.split('|').map(p => p.trim());
    const name = (parts[0] || '').replace(/^\*\*(.+)\*\*$/, '$1').trim();
    if (!name) continue;

    const { defaultSets, repHint } = parseSetsToken(parts[1] || '');
    const restSec = parts.length >= 3 && parts[2] !== '' ? parseRestSecondsToken(parts[2]) : 90;
    let note = parts.length >= 4 ? parts.slice(3).join(' | ').trim() : '';
    if (repHint && !note.toLocaleLowerCase('tr-TR').includes('tekrar')) {
      note = note ? `${repHint} · ${note}` : repHint;
    }

    current.exercises.push({ name, defaultSets, restSec, note });
  }

  return [...programsMap.values()].filter(p => p.exercises.length > 0);
}

function serializeCurrentWorkoutsToMd() {
  const programs = Object.values(workoutState.programs || {}).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  if (!programs.length) return WORKOUT_MD_TEMPLATE;

  return programs.map(prog => {
    const lines = [`## ${prog.name}`];
    (prog.exercises || []).forEach(ex => {
      const notePart = ex.note ? ` | ${ex.note}` : '';
      lines.push(`- ${ex.name} | ${ex.defaultSets || 3} | ${Number(ex.restSec) || 0}${notePart}`);
    });
    return lines.join('\n');
  }).join('\n\n');
}

function renderWorkoutMdLivePreview() {
  const input = document.getElementById('workoutMdInput');
  const preview = document.getElementById('workoutMdLivePreview');
  const badge = document.getElementById('workoutMdParseBadge');
  const statusMsg = document.getElementById('workoutMdStatusMsg');
  const submitBtn = document.getElementById('btnSubmitWorkoutMd');
  if (!input || !preview || !badge || !submitBtn) return;

  const raw = input.value.trim();
  if (!raw) {
    preview.innerHTML = '<p class="text-subtle">Sol tarafa spor programı Markdown\'ı yapıştırdığında programlar ve hareketler burada doğrulanır.</p>';
    badge.textContent = 'Bekleniyor';
    badge.className = 'px-2 py-0.5 rounded-full text-[10px] font-mono bg-obsidian border border-stroke text-subtle';
    if (statusMsg) statusMsg.textContent = 'En az 1 program başlığı (`## Push Day` vb.) ve 1 hareket satırı gerekli.';
    submitBtn.disabled = true;
    return;
  }

  const parsed = parseWorkoutProgramsMarkdown(raw);
  const totalExercises = parsed.reduce((sum, p) => sum + p.exercises.length, 0);
  const valid = parsed.length > 0 && totalExercises > 0;
  submitBtn.disabled = !valid;

  if (!valid) {
    badge.textContent = 'Eksik format';
    badge.className = 'px-2 py-0.5 rounded-full text-[10px] font-mono bg-amber-500/15 border border-amber-500/35 text-amber-300';
    if (statusMsg) statusMsg.textContent = 'En az 1 program başlığı (`## Push Day` vb.) ve altında 1 hareket satırı (`- Bench Press | 4 | 90`) gerekiyor.';
    preview.innerHTML = '<p class="text-amber-300 text-xs">Program başlığı veya hareket satırı algılanmadı. Yukarıdaki şablona göre yazabilirsin.</p>';
    return;
  }

  const existingByName = new Map(
    Object.values(workoutState.programs || {}).map(p => [normalizeExerciseKey(p.name), p])
  );

  let updateCount = 0;
  let newCount = 0;
  parsed.forEach(p => {
    if (existingByName.has(p.key)) updateCount++;
    else newCount++;
  });

  badge.textContent = `${parsed.length} program · ${totalExercises} hareket ✓`;
  badge.className = 'px-2 py-0.5 rounded-full text-[10px] font-mono bg-emerald-500/15 border border-emerald-500/35 text-emerald-300';
  if (statusMsg) {
    const parts = [];
    if (newCount > 0) parts.push(`${newCount} yeni program eklenecek`);
    if (updateCount > 0) parts.push(`${updateCount} mevcut program güncellenecek`);
    statusMsg.textContent = `${parts.join(', ')}; geçmişin ve son ağırlıkların korunur.`;
  }

  preview.innerHTML = parsed.map(prog => {
    const isUpdate = existingByName.has(prog.key);
    return `
      <div class="rounded-lg bg-surface border border-stroke/80 p-2.5 space-y-1.5">
        <div class="flex items-center justify-between gap-2">
          <span class="font-display font-semibold text-xs text-white truncate">${escapeHtml(prog.name)}</span>
          <span class="px-1.5 py-0.5 rounded text-[10px] font-mono shrink-0 ${isUpdate ? 'bg-amber-500/15 text-amber-300 border border-amber-500/30' : 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'}">
            ${isUpdate ? 'Güncelleme' : 'Yeni'} · ${prog.exercises.length}
          </span>
        </div>
        <div class="space-y-1">
          ${prog.exercises.map(ex => `
            <div class="text-[11px] text-zinc-300">
              <div class="flex items-center justify-between gap-2">
                <span class="truncate">${escapeHtml(ex.name)}</span>
                <span class="font-mono text-[10px] text-subtle shrink-0">${ex.defaultSets} set · ${ex.restSec > 0 ? `${ex.restSec}sn` : 'Dinl. yok'}</span>
              </div>
              ${ex.note ? `<div class="text-[10px] text-subtle truncate mt-0.5">${escapeHtml(ex.note)}</div>` : ''}
            </div>
          `).join('')}
        </div>
      </div>
    `;
  }).join('');
}

function openWorkoutMdModal() {
  const modal = document.getElementById('workoutMdModal');
  const formatPre = document.getElementById('workoutMdFormatPreview');
  const textarea = document.getElementById('workoutMdInput');
  if (!modal || !textarea) return;

  if (formatPre) formatPre.textContent = WORKOUT_MD_TEMPLATE;
  textarea.value = '';
  renderWorkoutMdLivePreview();
  if (!modal.open) modal.showModal();
  setTimeout(() => textarea.focus(), 20);
}

function applyWorkoutMdImport() {
  const modal = document.getElementById('workoutMdModal');
  const raw = document.getElementById('workoutMdInput')?.value || '';
  const parsed = parseWorkoutProgramsMarkdown(raw);
  if (!parsed.length) return;

  const existingByName = new Map(
    Object.values(workoutState.programs || {}).map(p => [normalizeExerciseKey(p.name), p])
  );
  const now = Date.now();
  const allExerciseNames = [];

  parsed.forEach(item => {
    const existing = existingByName.get(item.key);
    const programId = existing?.id || createId('prog');
    const exercises = item.exercises.map(ex => {
      allExerciseNames.push(ex.name);
      return {
        id: createId('pex'),
        name: ex.name,
        note: ex.note || '',
        defaultSets: ex.defaultSets,
        restSec: ex.restSec
      };
    });

    workoutState.programs[programId] = {
      id: programId,
      name: item.name,
      exercises,
      createdAt: existing?.createdAt || now,
      updatedAt: now
    };
  });

  ensureExercisesInPool(allExerciseNames);
  saveState();
  if (modal?.open) modal.close();
  renderAll();
}

// ==================== INIT ====================

[
  'workoutProgramModal',
  'workoutAddExerciseModal',
  'workoutNumpadModal',
  'workoutHistoryDetailModal',
  'workoutAllHistoryModal',
  'workoutMdModal',
  'backupModal'
].forEach(id => {
  const dlg = document.getElementById(id);
  if (dlg) attachDialogLightDismissFallback(dlg);
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    syncWakeLock();
    updateTimersDisplay();
  }
});

document.getElementById('btnTestBoxingBell')?.addEventListener('click', () => {
  primeAudioOnUserGesture();
  playBoxingRingBell();
});

document.getElementById('btnNewWorkoutProgram')?.addEventListener('click', () => openWorkoutProgramModal(null));

// Markdown Program Importer
const wkMdModal = document.getElementById('workoutMdModal');
document.getElementById('btnOpenWorkoutMdModal')?.addEventListener('click', openWorkoutMdModal);
wkMdModal?.addEventListener('click', e => {
  if (e.target.closest('[data-workout-md-close]')) wkMdModal.close();
});
document.getElementById('btnCopyWorkoutAiPrompt')?.addEventListener('click', e => {
  copyWorkoutTextWithFeedback(WORKOUT_AI_PROMPT, e.currentTarget, 'AI Promptu Kopyalandı ✓');
});
document.getElementById('btnCopyWorkoutMdTemplate')?.addEventListener('click', e => {
  copyWorkoutTextWithFeedback(WORKOUT_MD_TEMPLATE, e.currentTarget, 'Şablon Kopyalandı ✓');
});
document.getElementById('btnLoadCurrentWorkoutMd')?.addEventListener('click', () => {
  const textarea = document.getElementById('workoutMdInput');
  if (textarea) {
    textarea.value = serializeCurrentWorkoutsToMd();
    renderWorkoutMdLivePreview();
  }
});
document.getElementById('workoutMdInput')?.addEventListener('input', renderWorkoutMdLivePreview);
document.getElementById('workoutMdFileInput')?.addEventListener('change', async e => {
  const file = e.target.files?.[0];
  if (!file) return;
  const content = await file.text();
  const textarea = document.getElementById('workoutMdInput');
  if (textarea) {
    textarea.value = content;
    renderWorkoutMdLivePreview();
  }
  e.target.value = '';
});
document.getElementById('btnSubmitWorkoutMd')?.addEventListener('click', applyWorkoutMdImport);

document.getElementById('btnWorkoutWakeLock')?.addEventListener('click', () => {
  workoutState.keepAwake = !workoutState.keepAwake;
  saveState();
  syncWakeLock();
});

document.getElementById('btnFinishWorkout')?.addEventListener('click', finishActiveWorkout);
document.getElementById('btnCancelWorkout')?.addEventListener('click', cancelActiveWorkout);

document.getElementById('workoutRestBar')?.addEventListener('click', e => {
  const adjBtn = e.target.closest('[data-rest-adjust]');
  if (adjBtn) adjustRestTimer(Number(adjBtn.dataset.restAdjust) || 0);
});
document.getElementById('btnSkipRest')?.addEventListener('click', skipRestTimer);

const activeExContainer = document.getElementById('workoutActiveExercises');
activeExContainer?.addEventListener('change', e => {
  const restSelect = e.target.closest('[data-wk-ex-rest]');
  if (!restSelect) return;
  const ex = workoutState.activeSession?.exercises?.find(item => item.id === restSelect.dataset.wkExRest);
  if (!ex) return;
  ex.restSec = Math.max(0, Number(restSelect.value) || 0);
  saveState();
});

activeExContainer?.addEventListener('click', e => {
  const session = workoutState.activeSession;
  if (!session) return;

  const numpadBtn = e.target.closest('[data-wk-open-numpad]');
  if (numpadBtn) {
    openWorkoutNumpad(numpadBtn.dataset.exId, numpadBtn.dataset.setId, Number(numpadBtn.dataset.setIdx), numpadBtn.dataset.wkOpenNumpad);
    return;
  }

  const copyPrevBtn = e.target.closest('[data-wk-copy-prev]');
  if (copyPrevBtn) {
    const ex = session.exercises.find(item => item.id === copyPrevBtn.dataset.exId);
    const set = ex?.sets?.find(s => s.id === copyPrevBtn.dataset.setId);
    const prev = ex?.prevSets?.[Number(copyPrevBtn.dataset.setIdx)];
    if (set && prev) {
      set.weight = prev.weight || '';
      set.reps = prev.reps || '';
      saveState();
      renderActiveWorkoutView();
    }
    return;
  }

  const toggleBtn = e.target.closest('[data-wk-toggle-set]');
  if (toggleBtn) {
    primeAudioOnUserGesture();
    const ex = session.exercises.find(item => item.id === toggleBtn.dataset.exId);
    const set = ex?.sets?.find(s => s.id === toggleBtn.dataset.setId);
    if (!ex || !set) return;

    const willBeDone = !set.done;
    if (willBeDone) {
      const prev = ex.prevSets?.[Number(toggleBtn.dataset.setIdx)];
      if (!String(set.weight || '').trim() && prev?.weight) set.weight = prev.weight;
      if (!String(set.reps || '').trim() && prev?.reps) set.reps = prev.reps;
    }
    set.done = willBeDone;
    saveState();
    renderActiveWorkoutView();
    if (willBeDone && Number(ex.restSec) > 0) startRestTimer(Number(ex.restSec), ex.name);
    return;
  }

  const addSetBtn = e.target.closest('[data-wk-add-set]');
  if (addSetBtn) {
    const ex = session.exercises.find(item => item.id === addSetBtn.dataset.wkAddSet);
    if (!ex) return;
    const prevSet = ex.sets[ex.sets.length - 1];
    ex.sets.push({ id: createId('set'), weight: prevSet?.weight || '', reps: prevSet?.reps || '', done: false });
    saveState();
    renderActiveWorkoutView();
    return;
  }

  const removeSetBtn = e.target.closest('[data-wk-remove-set]');
  if (removeSetBtn) {
    const ex = session.exercises.find(item => item.id === removeSetBtn.dataset.exId);
    if (!ex || ex.sets.length <= 1) return;
    ex.sets = ex.sets.filter(s => s.id !== removeSetBtn.dataset.setId);
    saveState();
    renderActiveWorkoutView();
    return;
  }

  const removeExBtn = e.target.closest('[data-wk-remove-ex]');
  if (removeExBtn) {
    const ex = session.exercises.find(item => item.id === removeExBtn.dataset.wkRemoveEx);
    if (!ex || !window.confirm(`"${ex.name}" bu antrenmandan çıkarılsın mı?`)) return;
    session.exercises = session.exercises.filter(item => item.id !== ex.id);
    saveState();
    renderActiveWorkoutView();
  }
});

// Numpad
const numpadModal = document.getElementById('workoutNumpadModal');
numpadModal?.addEventListener('click', e => {
  if (e.target.closest('[data-workout-numpad-close]')) { numpadModal.close(); return; }
  const stepBtn = e.target.closest('[data-wk-np-step]');
  if (stepBtn) { applyWorkoutNumpadInput('step', stepBtn.dataset.wkNpStep); return; }
  const digitBtn = e.target.closest('[data-wk-np-digit]');
  if (digitBtn) { applyWorkoutNumpadInput('digit', digitBtn.dataset.wkNpDigit); return; }
  const keyBtn = e.target.closest('[data-wk-np-key]');
  if (keyBtn) applyWorkoutNumpadInput(keyBtn.dataset.wkNpKey);
});
document.getElementById('btnNumpadSelectWeight')?.addEventListener('click', () => {
  numpadState.activeField = 'weight';
  renderWorkoutNumpadDisplay();
});
document.getElementById('btnNumpadSelectReps')?.addEventListener('click', () => {
  numpadState.activeField = 'reps';
  renderWorkoutNumpadDisplay();
});
document.getElementById('btnWorkoutNumpadSave')?.addEventListener('click', () => commitWorkoutNumpad(false));
document.getElementById('btnWorkoutNumpadSaveDone')?.addEventListener('click', () => commitWorkoutNumpad(true));
numpadModal?.addEventListener('keydown', e => {
  if (!numpadModal.open) return;
  if (/^[0-9]$/.test(e.key)) { e.preventDefault(); applyWorkoutNumpadInput('digit', e.key); }
  else if (e.key === '.' || e.key === ',') { e.preventDefault(); applyWorkoutNumpadInput('dot'); }
  else if (e.key === 'Backspace') { e.preventDefault(); applyWorkoutNumpadInput('backspace'); }
  else if (e.key === 'Tab') { e.preventDefault(); numpadState.activeField = numpadState.activeField === 'weight' ? 'reps' : 'weight'; renderWorkoutNumpadDisplay(); }
  else if (e.key === 'Enter') { e.preventDefault(); commitWorkoutNumpad(true); }
});

// Add Exercise Mid-Workout
const addExModal = document.getElementById('workoutAddExerciseModal');
document.getElementById('btnAddExerciseMidWorkout')?.addEventListener('click', () => {
  if (!addExModal) return;
  document.getElementById('workoutAddExerciseForm')?.reset();
  renderExercisePoolDatalist();
  if (!addExModal.open) addExModal.showModal();
  setTimeout(() => document.getElementById('workoutQuickExNameInput')?.focus(), 20);
});
addExModal?.addEventListener('click', e => {
  if (e.target.closest('[data-workout-add-ex-close]')) addExModal.close();
});
document.getElementById('workoutAddExerciseForm')?.addEventListener('submit', e => {
  e.preventDefault();
  const session = workoutState.activeSession;
  if (!session) return;
  const name = document.getElementById('workoutQuickExNameInput')?.value.trim();
  const note = document.getElementById('workoutQuickExNoteInput')?.value.trim() || '';
  const defaultSets = Math.max(1, Math.min(15, Number(document.getElementById('workoutQuickExSetsInput')?.value) || 3));
  const restSec = Math.max(0, Math.min(600, Number(document.getElementById('workoutQuickExRestInput')?.value) || 90));
  if (!name) return;
  ensureExercisesInPool([name]);
  session.exercises.push(...buildSessionExercisesFromProgram([{ name, note, defaultSets, restSec }]));
  saveState();
  if (addExModal?.open) addExModal.close();
  renderAll();
});

// Programs
document.getElementById('workoutProgramsGrid')?.addEventListener('click', e => {
  const editBtn = e.target.closest('[data-open-program-edit]');
  if (editBtn) { openWorkoutProgramModal(editBtn.dataset.openProgramEdit); return; }
  const startBtn = e.target.closest('[data-start-program-id]');
  if (startBtn) startOrResumeWorkout(startBtn.dataset.startProgramId);
});

const progModal = document.getElementById('workoutProgramModal');
progModal?.addEventListener('click', e => {
  if (e.target.closest('[data-workout-prog-close]')) { progModal.close(); return; }
  const quickAdd = e.target.closest('[data-pool-quick-add]');
  if (quickAdd) {
    draftProgramExercises.push({ id: createId('pex'), name: quickAdd.dataset.poolQuickAdd, note: '', defaultSets: 3, restSec: 90 });
    renderProgramEditorRows();
    return;
  }
  const moveBtn = e.target.closest('[data-prog-ex-move]');
  if (moveBtn) {
    const idx = Number(moveBtn.dataset.progExIdx);
    const target = idx + (moveBtn.dataset.progExMove === 'up' ? -1 : 1);
    if (idx >= 0 && target >= 0 && target < draftProgramExercises.length) {
      [draftProgramExercises[idx], draftProgramExercises[target]] = [draftProgramExercises[target], draftProgramExercises[idx]];
      renderProgramEditorRows();
    }
    return;
  }
  const removeBtn = e.target.closest('[data-prog-ex-remove]');
  if (removeBtn) {
    draftProgramExercises = draftProgramExercises.filter(ex => ex.id !== removeBtn.dataset.progExRemove);
    renderProgramEditorRows();
  }
});

document.getElementById('workoutProgramExercisesEditor')?.addEventListener('input', e => {
  const fieldEl = e.target.closest('[data-prog-ex-field]');
  if (!fieldEl) return;
  const ex = draftProgramExercises.find(item => item.id === fieldEl.dataset.progExId);
  if (!ex) return;
  const key = fieldEl.dataset.progExField;
  ex[key] = key === 'defaultSets' || key === 'restSec' ? Number(fieldEl.value) : fieldEl.value;
});

document.getElementById('btnWorkoutProgramAddRow')?.addEventListener('click', () => {
  const newRow = { id: createId('pex'), name: '', note: '', defaultSets: 3, restSec: 90 };
  draftProgramExercises.push(newRow);
  renderProgramEditorRows();
  requestAnimationFrame(() => {
    document.querySelector(`[data-prog-ex-field="name"][data-prog-ex-id="${newRow.id}"]`)?.focus();
  });
});

document.getElementById('btnSaveWorkoutProgram')?.addEventListener('click', saveDraftProgram);
document.getElementById('btnDeleteWorkoutProgram')?.addEventListener('click', () => {
  const progId = document.getElementById('workoutProgramIdInput')?.value;
  const prog = progId ? workoutState.programs[progId] : null;
  if (!prog || !window.confirm(`"${prog.name}" programı silinsin mi?`)) return;
  delete workoutState.programs[progId];
  saveState();
  if (progModal?.open) progModal.close();
  renderAll();
});

// History
const handleHistoryOpen = e => {
  const btn = e.target.closest('[data-wk-history-open]');
  if (btn) openHistoryDetailModal(btn.dataset.wkHistoryOpen);
};
document.getElementById('workoutHistoryList')?.addEventListener('click', handleHistoryOpen);
document.getElementById('workoutAllHistoryBody')?.addEventListener('click', handleHistoryOpen);

document.getElementById('btnOpenAllWorkoutHistory')?.addEventListener('click', () => {
  const allModal = document.getElementById('workoutAllHistoryModal');
  if (!allModal) return;
  renderAllHistoryModalBody();
  if (!allModal.open) allModal.showModal();
});
document.getElementById('workoutAllHistoryModal')?.addEventListener('click', e => {
  if (e.target.closest('[data-workout-all-hist-close]')) e.currentTarget.close();
});

const detailModal = document.getElementById('workoutHistoryDetailModal');
detailModal?.addEventListener('click', e => {
  if (e.target.closest('[data-workout-hist-detail-close]')) detailModal.close();
});
document.getElementById('btnDeleteWorkoutHistoryItem')?.addEventListener('click', () => {
  if (!activeHistoryDetailId || !window.confirm('Bu antrenman geçmişten silinsin mi?')) return;
  workoutState.history = workoutState.history.filter(h => h.id !== activeHistoryDetailId);
  activeHistoryDetailId = null;
  saveState();
  if (detailModal?.open) detailModal.close();
  renderAll();
});

// Backup Export / Import
const backupModal = document.getElementById('backupModal');
document.getElementById('btnOpenBackupModal')?.addEventListener('click', () => {
  if (backupModal && !backupModal.open) backupModal.showModal();
});
backupModal?.addEventListener('click', e => {
  if (e.target.closest('[data-backup-close]')) backupModal.close();
});
document.getElementById('btnDownloadBackup')?.addEventListener('click', () => {
  const blob = new Blob([JSON.stringify(workoutState, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `spor-yedek-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
});
document.getElementById('inputRestoreBackup')?.addEventListener('change', async e => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const parsed = JSON.parse(await file.text());
    if (!parsed || typeof parsed !== 'object' || (!parsed.programs && !parsed.history)) {
      window.alert('Geçerli bir Spor Takip yedek dosyası değil.');
      return;
    }
    if (!window.confirm('Mevcut verilerin üzerine bu yedek geri yüklensin mi?')) return;
    workoutState = normalizeState(parsed);
    saveState();
    renderAll();
    if (backupModal?.open) backupModal.close();
  } catch {
    window.alert('JSON dosyası okunamadı.');
  } finally {
    e.target.value = '';
  }
});

if (workoutState.activeSession) {
  ensureTickerRunning();
  syncWakeLock();
}

renderAll();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}
