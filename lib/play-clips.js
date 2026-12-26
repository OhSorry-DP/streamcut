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
    return {
      id: `${id}:${responseOrder}`,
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
