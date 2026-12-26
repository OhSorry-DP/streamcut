import { defaultFileStem, normalizeFileName } from './queue-state.js';

const DIFFICULTIES = { N: 'NORMAL', H: 'HYPER', A: 'ANOTHER', L: 'LEGGENDARIA' };
const finite = value => typeof value === 'number' && Number.isFinite(value);
const numberOrNull = value => {
  if (value === '' || value === null || value === undefined) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

export function calculateClipRange({ positionSec, previousPositionSec, durationSec, notes, judge16 }) {
  let playedSec = finite(durationSec) && durationSec > 0 ? durationSec : null;
  const counts = typeof judge16 === 'string' ? judge16.trim().split(/\s+/).slice(0, 10).map(Number) : [];
  const validJudgements = finite(notes) && notes > 0 && counts.length === 10 && counts.every(value => finite(value) && value >= 0);
  const judged = validJudgements ? counts.reduce((sum, value) => sum + value, 0) : null;
  const stopped = validJudgements && judged < notes * 0.95;
  if (stopped && playedSec !== null) {
    playedSec *= judged / notes;
  }
  const baseStart = playedSec === null ? positionSec - 150 : positionSec - playedSec - 15;
  return {
    startSec: finite(previousPositionSec) ? Math.max(baseStart, previousPositionSec + 10) : baseStart,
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

export async function loadPlayClips({ infId, releaseTimestamp, videoDurationSec, fetchImpl = fetch, signal }) {
  const id = typeof infId === 'string' ? infId.trim() : '';
  if (!/^[A-Za-z0-9]{1,64}$/.test(id)) throw Object.assign(new Error('Invalid INF ID'), { code: 'INVALID_INF_ID' });
  const fail = () => Object.assign(new Error('Plays failed'), { code: signal?.aborted ? 'ABORTED' : 'PLAYS_FAILED' });
  let data;
  try { data = await requestJson(`https://iidx.in/api/${encodeURIComponent(id)}/plays?limit=1000`, fetchImpl, signal); }
  catch { throw fail(); }
  if (!Array.isArray(data?.plays)) throw fail();
  const ordered = data.plays.map((play, index) => ({ play, index, timestamp: Date.parse(play?.timestamp) / 1000 - releaseTimestamp }))
    .filter(({ play, timestamp }) => (!Number.isFinite(Number(play?.song_id)) || Number(play.song_id) >= 0) && finite(timestamp) && timestamp >= 0 && timestamp <= videoDurationSec)
    .sort((a, b) => a.timestamp - b.timestamp || a.index - b.index);
  const previousByIndex = new Map();
  let previous = null;
  for (const item of ordered) {
    previousByIndex.set(item.index, previous);
    previous = item.timestamp;
  }
  const chartKeys = new Map();
  for (const { play } of ordered) {
    const match = /^DP([NHAL])$/i.exec(String(play.difficulty || ''));
    if (play.textage_song_id && match) {
      const diff = DIFFICULTIES[match[1].toUpperCase()];
      chartKeys.set(`${play.textage_song_id}:${diff}`, { textage: play.textage_song_id, diff });
    }
  }
  const chartDurations = new Map();
  const pending = [...chartKeys.entries()];
  let next = 0;
  async function worker() {
    while (next < pending.length && !signal?.aborted) {
      const [key, chart] = pending[next++];
      const params = new URLSearchParams({ textage_id: String(chart.textage), diff: chart.diff, features: 'full' });
      try {
        const result = await requestJson(`https://iidx.in/api/song?${params}`, fetchImpl, signal);
        const entries = Array.isArray(result?.charts) ? result.charts : [];
        const selected = entries.find(entry => String(entry?.diff || '').toUpperCase() === chart.diff);
        const raw = selected?.physical?.features?.NOTES?.duration;
        let duration = finite(raw) && raw > 0 ? raw / 2 : null;
        if (duration === null && Array.isArray(selected?.timeline?.notes)) {
          const fallback = selected.timeline.notes.length - 2.4;
          if (fallback > 0) duration = fallback;
        }
        chartDurations.set(key, duration);
      } catch {
        chartDurations.set(key, null);
        if (signal?.aborted) return;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(5, pending.length) }, worker));
  if (signal?.aborted) throw fail();
  const plays = ordered.map(({ play, index, timestamp }) => {
    const match = /^DP([NHAL])$/i.exec(String(play.difficulty || ''));
    let duration = play.textage_song_id && match
      ? chartDurations.get(`${play.textage_song_id}:${DIFFICULTIES[match[1].toUpperCase()]}`)
      : null;
    const speed = Number(play.play_speed);
    if (duration && typeof play.play_speed === 'string' && play.play_speed.trim() && finite(speed) && speed > 0) {
      duration /= speed;
    }
    const range = calculateClipRange({
      positionSec: timestamp,
      previousPositionSec: previousByIndex.get(index) ?? null,
      durationSec: duration,
      notes: numberOrNull(play.notes),
      judge16: play.judge_16,
    });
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
    const rank = Number.isFinite(Number(rankValue)) && Number(rankValue) < 0 ? '' : rankValue;
    return {
      id: String(index),
      positionSec: timestamp,
      previousPositionSec: previousByIndex.get(index) ?? null,
      ...range,
      title,
      difficulty,
      lamp: numberOrNull(play.clear_lamp),
      rank,
      rate: numberOrNull(play.dj_rate_pct),
      ex: numberOrNull(play.ex_score),
      miss: miss !== null && miss < 0 ? null : miss,
      fileName,
    };
  });
  return { plays };
}
