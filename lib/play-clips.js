import { defaultFileStem, normalizeFileName } from './queue-state.js';

const DIFFICULTIES = { N: 'NORMAL', H: 'HYPER', A: 'ANOTHER', L: 'LEGGENDARIA' };
const finite = value => typeof value === 'number' && Number.isFinite(value);
const numberOrNull = value => {
  if (value === '' || value === null || value === undefined) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

export function parseInfIds(text) {
  const values = typeof text === 'string' ? text.trim().split(/[\s,]+/).filter(Boolean) : [];
  const ids = [...new Set(values)];
  if (ids.length > 5 || ids.some(id => !/^[A-Za-z0-9]{1,64}$/.test(id))) {
    throw Object.assign(new Error('INF ID는 영문과 숫자 1~64자로, 여러 개면 쉼표로 구분해 5개까지 입력하세요.'), { code: 'INVALID_INF_ID' });
  }
  return ids;
}

export function calculateClipRange({ positionSec, previousPositionSec, durationSec, notes, judge16 }) {
  let playedSec = finite(durationSec) && durationSec > 0 ? durationSec : null;
  const counts = typeof judge16 === 'string' ? judge16.trim().split(/\s+/).slice(0, 10).map(Number) : [];
  const validJudgements = finite(notes) && notes > 0 && counts.length === 10 && counts.every(value => finite(value) && value >= 0);
  const judged = validJudgements ? counts.reduce((sum, value) => sum + value, 0) : null;
  const stopped = validJudgements && judged < notes * 0.95;
  if (stopped && playedSec !== null) playedSec *= judged / notes;
  const baseStart = playedSec === null ? positionSec - 150 : positionSec - playedSec - 15;
  const limited = finite(previousPositionSec) && previousPositionSec + 10 < positionSec;
  return {
    startSec: limited ? Math.max(baseStart, previousPositionSec + 10) : baseStart,
    endSec: stopped ? null : positionSec + 15,
    playedSec,
    stopped,
  };
}

async function requestJson(url, fetchImpl, signal) {
  const controller = new AbortController();
  if (signal?.aborted) throw Object.assign(new Error('Aborted'), { code: 'ABORTED' });
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetchImpl(url, { signal: controller.signal });
    if (!response.ok) throw new Error('HTTP');
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Body');
    const chunks = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 8 * 1024 * 1024) {
        await reader.cancel();
        throw new Error('Limit');
      }
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks.map(chunk => Buffer.from(chunk)))));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

function chartDuration(result, diff) {
  const entries = Array.isArray(result?.charts) ? result.charts : [];
  const selected = entries.find(entry => String(entry?.diff || '').toUpperCase() === diff);
  const raw = selected?.physical?.features?.NOTES?.duration;
  if (finite(raw) && raw > 0) return raw / 2;
  if (Array.isArray(selected?.timeline?.notes)) {
    const fallback = selected.timeline.notes.length - 2.4;
    if (fallback > 0) return fallback;
  }
  return null;
}

export async function loadPlayClips({ infId, releaseTimestamp, videoDurationSec, fetchImpl = fetch, signal }) {
  const ids = parseInfIds(infId);
  if (!ids.length) throw Object.assign(new Error('INF ID는 영문과 숫자 1~64자로, 여러 개면 쉼표로 구분해 5개까지 입력하세요.'), { code: 'INVALID_INF_ID' });
  const responses = await Promise.all(ids.map(async (id, inputOrder) => {
    try {
      const data = await requestJson(`https://iidx.in/api/${encodeURIComponent(id)}/plays?limit=1000`, fetchImpl, signal);
      if (!Array.isArray(data?.plays)) throw new Error('Plays');
      return { id, inputOrder, data };
    } catch { return { id, inputOrder, data: null }; }
  }));
  if (signal?.aborted) throw Object.assign(new Error('Aborted'), { code: 'ABORTED' });
  const failedIds = responses.filter(row => !row.data).map(row => row.id);
  if (!responses.some(row => row.data)) throw Object.assign(new Error('Plays failed'), { code: 'PLAYS_FAILED' });
  const recentTasks = responses.filter(row => row.data).flatMap(({ id, data }) => {
    const dates = new Set((data.plays || []).filter(play => {
      const seconds = Date.parse(play?.timestamp) / 1000 - releaseTimestamp;
      return finite(seconds) && seconds >= 0 && seconds <= videoDurationSec && /^(DP|SP)[NHAL]$/i.test(String(play?.difficulty || '')) && play?.textage_song_id != null;
    }).map(play => {
      const time = Date.parse(play?.timestamp);
      return Number.isFinite(time) ? new Date(time + 9 * 60 * 60 * 1000).toISOString().slice(0, 10) : null;
    }).filter(Boolean));
    return [...dates].flatMap(date => ['dp', 'sp'].map(side => ({ id, date, side })));
  });
  const recentRows = new Map();
  let recentNext = 0;
  async function recentWorker() {
    while (recentNext < recentTasks.length && !signal?.aborted) {
      const task = recentTasks[recentNext++];
      const suffix = task.side === 'dp' ? `/${encodeURIComponent(task.id)}/recent?date=${task.date}` : `/sp/${encodeURIComponent(task.id)}/recent?date=${task.date}&limit=100`;
      try {
        const data = await requestJson(`https://iidx.in/api${suffix}`, fetchImpl, signal);
        if (Array.isArray(data?.rows)) recentRows.set(`${task.id}:${task.side}:${task.date}`, data.rows);
      } catch { /* 최근 기록 조회 실패는 후보 기록에 영향을 주지 않는다. */ }
    }
  }
  await Promise.all(Array.from({ length: Math.min(5, recentTasks.length) }, recentWorker));
  if (signal?.aborted) throw Object.assign(new Error('Aborted'), { code: 'ABORTED' });
  const improvements = buildImprovements(responses, recentRows);
  const ordered = responses.flatMap(({ id, inputOrder, data }) => (data?.plays || []).map((play, responseOrder) => ({ id, inputOrder, play, responseOrder, timestamp: Date.parse(play?.timestamp) / 1000 - releaseTimestamp })))
    .filter(({ play, timestamp }) => (!Number.isFinite(Number(play?.song_id)) || Number(play.song_id) >= 0) && finite(timestamp) && timestamp >= 0 && timestamp <= videoDurationSec)
    .sort((a, b) => a.timestamp - b.timestamp || a.inputOrder - b.inputOrder || a.responseOrder - b.responseOrder);
  for (let index = 0; index < ordered.length; index++) ordered[index].previousPositionSec = index ? ordered[index - 1].timestamp : null;

  const chartKeys = new Map();
  for (const { play } of ordered) {
    const match = /^(DP|SP)([NHAL])$/i.exec(String(play.difficulty || ''));
    if (play.textage_song_id && match) {
      const diff = DIFFICULTIES[match[2].toUpperCase()];
      const side = match[1].toUpperCase();
      chartKeys.set(`${side}:${play.textage_song_id}:${diff}`, { textage: play.textage_song_id, diff, side });
    }
  }
  const chartDurations = new Map(), spFallbackDurations = new Map();
  const pending = [...chartKeys.entries()];
  let next = 0;
  async function worker() {
    while (next < pending.length && !signal?.aborted) {
      const [key, chart] = pending[next++];
      const params = new URLSearchParams({ textage_id: String(chart.textage), diff: chart.diff, features: 'full' });
      let duration = null;
      try { duration = chartDuration(await requestJson(`https://iidx.in/api/song?${params}`, fetchImpl, signal), chart.diff); } catch { /* SP 보조 조회 대상으로 넘긴다. */ }
      chartDurations.set(key, duration);
      if (chart.side === 'SP' && duration === null && !signal?.aborted) {
        try {
          const spParams = new URLSearchParams({ textage_id: String(chart.textage), diff: chart.diff });
          const result = await requestJson(`https://iidx.in/api/song/sp?${spParams}`, fetchImpl, signal);
          const selected = (Array.isArray(result?.charts) ? result.charts : []).find(entry => String(entry?.diff || '').toUpperCase() === chart.diff);
          const notes = Number(selected?.note_count), nps = Number(selected?.nps);
          if (notes > 0 && nps > 0) spFallbackDurations.set(key, notes / nps);
        } catch { /* 길이 미상으로 유지한다. */ }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(5, pending.length) }, worker));
  if (signal?.aborted) throw Object.assign(new Error('Aborted'), { code: 'ABORTED' });
  const plays = ordered.map(({ id, play, timestamp, previousPositionSec, responseOrder }) => {
    const match = /^(DP|SP)([NHAL])$/i.exec(String(play.difficulty || ''));
    const key = match && play.textage_song_id ? `${match[1].toUpperCase()}:${play.textage_song_id}:${DIFFICULTIES[match[2].toUpperCase()]}` : null;
    let duration = key ? chartDurations.get(key) : null;
    if (duration === null && key && match[1].toUpperCase() === 'SP') duration = spFallbackDurations.get(key) ?? null;
    const speed = Number(play.play_speed);
    if (duration && typeof play.play_speed === 'string' && play.play_speed.trim() && finite(speed) && speed > 0) duration /= speed;
    const range = calculateClipRange({ positionSec: timestamp, previousPositionSec, durationSec: duration, notes: numberOrNull(play.notes), judge16: play.judge_16 });
    const title = typeof play.title === 'string' ? play.title : '';
    const difficulty = typeof play.difficulty === 'string' ? play.difficulty : '';
    const stem = defaultFileStem(`${title} ${difficulty}`);
    let fileName;
    try {
      fileName = normalizeFileName(stem);
    } catch {
      fileName = normalizeFileName((stem.slice(0, 119) + '_').slice(0, 120));
    }
    const miss = numberOrNull(play.miss_count);
    const rankValue = String(play.dj_rank ?? '');
    const date = new Date(Date.parse(play.timestamp) + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const side = match ? (match[1].toUpperCase() === 'DP' ? 'dp' : 'sp') : null;
    const diff = match ? DIFFICULTIES[match[2].toUpperCase()] : null;
    const recent = side && diff && play.textage_song_id != null ? recentPlayRow({ id, side, diff, date, textage: String(play.textage_song_id), recentRows }) : null;
    const recentSongId = strictNumber(recent?.song_id);
    const webSongId = Number.isSafeInteger(recentSongId) && recentSongId > 0 ? recentSongId : null;
    const playLogId = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(play.timestamp) && responseOrder >= (responses.find(row => row.id === id)?.data?.plays?.length || 0) - 100
      ? play.timestamp.replace(/\D/g, '') : null;
    return {
      id: `${id}:${responseOrder}`,
      infId: id,
      side,
      diff,
      textageSongId: play.textage_song_id == null ? null : String(play.textage_song_id),
      webSongId,
      playLogId,
      improvement: improvements.get(`${id}:${responseOrder}`) || null,
      positionSec: timestamp,
      previousPositionSec,
      ...range,
      title,
      difficulty,
      lamp: numberOrNull(play.clear_lamp),
      rank: Number.isFinite(Number(rankValue)) && Number(rankValue) < 0 ? '' : rankValue,
      rate: numberOrNull(play.dj_rate_pct),
      ex: numberOrNull(play.ex_score),
      miss: miss !== null && miss < 0 ? null : miss,
      fileName,
    };
  });
  return { plays, failedIds };
}

function buildImprovements(responses, recentRows) {
  const ordered = responses.flatMap(({ id, inputOrder, data }) => (data?.plays || []).map((play, responseOrder) => ({ id, inputOrder, play, responseOrder, milliseconds: Date.parse(play?.timestamp) })))
    .filter(entry => Number.isFinite(entry.milliseconds) && /^(DP|SP)[NHAL]$/i.test(String(entry.play?.difficulty || '')) && entry.play?.textage_song_id != null)
    .sort((a, b) => a.milliseconds - b.milliseconds || a.inputOrder - b.inputOrder || a.responseOrder - b.responseOrder);
  const improvements = new Map();
  for (const [key, rows] of recentRows) {
    const [id, side, date] = key.split(':');
    for (const row of rows) {
      if (!recentRowMatchesDate(row, date)) continue;
      const diff = String(row?.diff || '').toUpperCase();
      const textage = String(row?.textage_song_id ?? '');
      const chartPlays = ordered.filter(entry => entry.id === id && new Date(entry.milliseconds + 9 * 60 * 60 * 1000).toISOString().slice(0, 10) === date &&
        String(entry.play.difficulty).toUpperCase().startsWith(side.toUpperCase()) &&
        DIFFICULTIES[String(entry.play.difficulty).slice(-1).toUpperCase()] === diff && String(entry.play.textage_song_id) === textage);
      if (!chartPlays.length) continue;
      let bestEx = strictNumber(row.prev_ex_score);
      let bestLamp = lampNumber(row.prev_lamp);
      let bestMiss = validMiss(row.prev_bp);
      const isNewChart = row.prev_lamp === 'NO PLAY' || (Object.hasOwn(row, 'prev_lamp') && row.prev_lamp === null && Object.hasOwn(row, 'prev_ex_score') && row.prev_ex_score === null);
      let newShown = false;
      const finalEx = strictNumber(row.ex_score), finalLamp = lampNumber(row.lamp), finalMiss = validMiss(row.bp);
      for (const entry of chartPlays) {
        const play = entry.play;
        const range = calculateClipRange({ positionSec: 0, previousPositionSec: null, durationSec: null, notes: numberOrNull(play.notes), judge16: play.judge_16 });
        const stopped = range.stopped;
        const ex = strictNumber(play.ex_score), lamp = strictNumber(play.clear_lamp), miss = validMiss(play.miss_count);
        let mark = null;
        if (stopped) {
          bestEx = maxKnown(bestEx, ex);
          bestLamp = maxKnown(bestLamp, lamp);
        } else if (isNewChart && !newShown) {
          mark = { isNew: true, exDelta: null, lampFrom: null, lampTo: null, missDelta: null };
          newShown = true;
          bestEx = maxKnown(bestEx, ex);
          bestLamp = maxKnown(bestLamp, lamp);
          bestMiss = minKnown(bestMiss, miss);
        } else {
          const exDelta = bestEx !== null && ex !== null && finalEx !== null && ex > bestEx && ex <= finalEx ? ex - bestEx : null;
          const lampFrom = bestLamp !== null && lamp !== null && finalLamp !== null && lamp > bestLamp && lamp <= finalLamp ? bestLamp : null;
          const lampTo = lampFrom === null ? null : lamp;
          const missDelta = bestMiss !== null && miss !== null && finalMiss !== null && miss < bestMiss && miss >= finalMiss ? bestMiss - miss : null;
          if (exDelta !== null || lampFrom !== null || missDelta !== null) mark = { isNew: false, exDelta, lampFrom, lampTo, missDelta };
          bestEx = maxKnown(bestEx, ex);
          bestLamp = maxKnown(bestLamp, lamp);
          bestMiss = minKnown(bestMiss, miss);
        }
        improvements.set(`${id}:${entry.responseOrder}`, mark);
      }
    }
  }
  return improvements;
}
function recentRowMatchesDate(row, requestedDate) {
  const day = typeof row?.date_kst === 'string' ? row.date_kst : typeof row?.played === 'string' ? row.played : null;
  if (day) return day === requestedDate;
  if (typeof row?.date === 'string' && Number.isFinite(Date.parse(row.date))) {
    const actual = /^\d{4}-\d\d-\d\d$/.test(row.date) ? row.date : new Date(Date.parse(row.date) + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
    return actual === requestedDate;
  }
  return true;
}
function recentPlayRow({ id, side, diff, date, textage, recentRows }) {
  const rows = recentRows.get(`${id}:${side}:${date}`) || [];
  return rows.find(row => recentRowMatchesDate(row, date) && String(row?.textage_song_id ?? '') === textage && String(row?.diff ?? '').toUpperCase() === diff) || null;
}
function strictNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}
function lampNumber(value) {
  if (typeof value === 'string') {
    const lamps = { 'NO PLAY': 0, FAILED: 1, ASSIST: 2, EASY: 3, CLEAR: 4, HARD: 5, 'EX HARD': 6, 'FULL COMBO': 7 };
    const normalized = value.trim().toUpperCase().replace(/\s+/g, ' ');
    if (Object.hasOwn(lamps, normalized)) return lamps[normalized];
  }
  const number = strictNumber(value);
  return Number.isInteger(number) && number >= 0 && number <= 7 ? number : null;
}
function validMiss(value) { const number = strictNumber(value); return number !== null && number >= 0 ? number : null; }
function maxKnown(a, b, c) { const values = [a, b, c].filter(Number.isFinite); return values.length ? Math.max(...values) : null; }
function minKnown(a, b, c) { const values = [a, b, c].filter(Number.isFinite); return values.length ? Math.min(...values) : null; }

export async function resolveWebSongId({ textageSongId, diff, fetchImpl = fetch, signal }) {
  const params = new URLSearchParams({ textage_id: String(textageSongId), diff: String(diff) });
  const data = await requestJson(`https://iidx.in/api/song/sp?${params}`, fetchImpl, signal);
  // 곡 번호는 채보 줄이 아니라 응답 맨 위에 문자열로 온다.
  const id = Number(data?.song_id);
  if (!Number.isSafeInteger(id) || id <= 0) throw Object.assign(new Error('Song unavailable'), { code: 'SONG_UNAVAILABLE' });
  return id;
}
