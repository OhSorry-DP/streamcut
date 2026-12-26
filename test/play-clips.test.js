import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateClipRange, loadPlayClips, parseInfIds } from '../lib/play-clips.js';

function response(payload, ok = true) {
  return { ok, body: new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(JSON.stringify(payload))); controller.close(); } }) };
}

test('클립 구간은 직전 판에 닿지 않도록 제한한다', () => {
  assert.deepEqual(calculateClipRange({ positionSec: 200, previousPositionSec: 180, durationSec: 120, notes: 100, judge16: '100 0 0 0 0 0 0 0 0 0' }), { startSec: 190, endSec: 215, playedSec: 120, stopped: false });
});

test('길이 미상은 위치 150초 전부터 시작하고 판정값 누락은 길이를 줄이지 않는다', () => {
  assert.deepEqual(calculateClipRange({ positionSec: 200, previousPositionSec: null, durationSec: null, notes: 100, judge16: '' }), { startSec: 50, endSec: 215, playedSec: null, stopped: false });
  assert.deepEqual(calculateClipRange({ positionSec: 200, previousPositionSec: null, durationSec: 100, notes: 100, judge16: '90 0' }), { startSec: 85, endSec: 215, playedSec: 100, stopped: false });
});

test('판정 합계가 노트의 95%보다 적을 때만 길이를 줄인다', () => {
  assert.deepEqual(calculateClipRange({ positionSec: 200, previousPositionSec: null, durationSec: 100, notes: 100, judge16: '80 0 0 0 0 0 0 0 0 0' }), { startSec: 105, endSec: null, playedSec: 80, stopped: true });
  assert.deepEqual(calculateClipRange({ positionSec: 200, previousPositionSec: 100, durationSec: null, notes: 100, judge16: '80 0 0 0 0 0 0 0 0 0' }), { startSec: 110, endSec: null, playedSec: null, stopped: true });
});

test('정확히 95%면 길이를 줄이지 않고 배속 1은 길이를 유지한다', async () => {
  assert.equal(calculateClipRange({ positionSec: 200, previousPositionSec: null, durationSec: 100, notes: 100, judge16: '95 0 0 0 0 0 0 0 0 0' }).playedSec, 100);
  const play = { timestamp: '2026-11-27T09:05:36.415Z', song_id: '29029', title: 'Fegrix', difficulty: 'DPA', notes: '1803', ex_score: '2214', miss_count: '90', clear_lamp: '1', dj_rate_pct: '61.40', dj_rank: 'B', judge_16: '374 271 214 17 55 442 311 132 8 10 44 15 270 283 215 160', play_speed: '1.00', textage_song_id: 'fegrix' };
  const urls = [];
  const fetchImpl = async url => {
    urls.push(url);
    const parsed = new URL(url);
    const payload = parsed.pathname.endsWith('/plays') ? { plays: [play] }
      : parsed.pathname === '/api/song' ? { charts: [{ diff: 'ANOTHER', physical: { features: { NOTES: { duration: 240 } } } }] }
        : parsed.pathname.includes('/recent') ? { rows: [] } : { charts: [] };
    return {
      ok: true,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(JSON.stringify(payload)));
          controller.close();
        },
      }),
    };
  };
  const releaseTimestamp = Date.parse(play.timestamp) / 1000 - 45;
  const { plays } = await loadPlayClips({ infId: 'C123', releaseTimestamp, videoDurationSec: 60, fetchImpl });
  assert.deepEqual({ title: plays[0].title, difficulty: plays[0].difficulty, playedSec: plays[0].playedSec, stopped: plays[0].stopped, rank: plays[0].rank, rate: plays[0].rate, miss: plays[0].miss, ex: plays[0].ex }, { title: 'Fegrix', difficulty: 'DPA', playedSec: 120, stopped: false, rank: 'B', rate: 61.4, miss: 90, ex: 2214 });
  assert.ok(urls.some(url => new URL(url).searchParams.get('diff') === 'ANOTHER'));
});

test('성공한 두 INF 기록을 합치고 실패 ID와 계정을 넘는 직전 판 제한을 반환한다', async () => {
  const makePlay = (timestamp, title) => ({ timestamp: new Date(timestamp * 1000).toISOString(), song_id: '1', title, difficulty: 'SPA', notes: '100', clear_lamp: '5' });
  const releaseTimestamp = 1_800_000_000;
  const fetchImpl = async url => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('/A/plays')) return response({ plays: [makePlay(releaseTimestamp + 100, 'A 곡')] });
    if (parsed.pathname.endsWith('/B/plays')) return response({ plays: [makePlay(releaseTimestamp + 140, 'B 곡')] });
    if (parsed.pathname.endsWith('/C/plays')) return response({}, false);
    return response({ charts: [] });
  };
  const result = await loadPlayClips({ infId: 'A, B, C', releaseTimestamp, videoDurationSec: 200, fetchImpl });
  assert.deepEqual(result.failedIds, ['C']);
  assert.equal(result.plays.length, 2);
  assert.equal(new Set(result.plays.map(play => play.id)).size, 2);
  assert.deepEqual(result.plays.map(play => play.id), ['A:0', 'B:0']);
  assert.equal(result.plays[1].previousPositionSec, 100);
  assert.equal(result.plays[1].startSec, 110);
  assert.deepEqual(parseInfIds('A, B A'), ['A', 'B']);
});

test('SP는 DP 공통 길이를 먼저 쓰고 SP 보조 추정치는 DP에 적용하지 않는다', async () => {
  const releaseTimestamp = 1_800_000_000;
  const plays = ['DPA', 'SPA', 'DPH', 'SPH'].map((difficulty, index) => ({
    timestamp: new Date((releaseTimestamp + 300 + index * 30) * 1000).toISOString(),
    song_id: '2', title: difficulty, difficulty, notes: '100', textage_song_id: index < 2 ? 'same-song' : 'dp-first',
  }));
  const spFallbackCalls = [];
  const fetchImpl = async url => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('/plays')) return response({ plays });
    if (parsed.pathname === '/api/song') {
      if (parsed.searchParams.get('textage_id') === 'dp-first') return response({ charts: [{ diff: 'HYPER', physical: { features: { NOTES: { duration: 120 } } } }] });
      return response({}, false);
    }
    if (parsed.pathname === '/api/song/sp') {
      spFallbackCalls.push(parsed.searchParams.get('textage_id'));
      return response({ charts: [{ diff: 'ANOTHER', note_count: 1800, nps: 15 }, { diff: 'HYPER', note_count: 1800, nps: 15 }] });
    }
    return response({ charts: [] });
  };
  const result = await loadPlayClips({ infId: 'A', releaseTimestamp, videoDurationSec: 400, fetchImpl });
  assert.equal(result.plays.find(play => play.difficulty === 'DPA').playedSec, null);
  assert.equal(result.plays.find(play => play.difficulty === 'SPA').playedSec, 120);
  assert.equal(result.plays.find(play => play.difficulty === 'DPH').playedSec, 60);
  assert.equal(result.plays.find(play => play.difficulty === 'SPH').playedSec, 60);
  assert.deepEqual(spFallbackCalls, ['same-song']);
});

test('방송 전 기록부터 누적하고 반복 채보·모드별 NEW·최종값 초과·미상·누락·부분 실패를 판정한다', async () => {
  const releaseTimestamp = Date.parse('2026-12-20T00:00:00Z') / 1000;
  const make = (offset, difficulty, textage, ex, lamp, miss) => ({ timestamp: new Date((releaseTimestamp + offset) * 1000).toISOString(), song_id: String(100 + offset), title: textage, difficulty, notes: '100', judge_16: '100 0 0 0 0 0 0 0 0 0', textage_song_id: textage, ex_score: ex, clear_lamp: lamp, miss_count: miss });
  const plays = [make(-30, 'DPA', 'chart-a', 900, 1, 100), make(10, 'DPA', 'chart-a', 1300, 3, 80), make(20, 'DPA', 'chart-a', 1100, 5, 0), make(30, 'SPA', 'chart-b', 500, 2, 10), make(35, 'SPA', 'chart-b', 600, 4, 0), make(40, 'DPH', 'missing', 300, 1, 20)];
  const recent = [
    { played: '2026-12-20', textage_song_id: 'chart-a', diff: 'ANOTHER', song_id: 1104, prev_lamp: 'NO PLAY', prev_ex_score: null, prev_bp: null, ex_score: 1200, lamp: 'HARD', bp: 0 },
    { date_kst: '2026-12-20', textage_song_id: 'chart-b', diff: 'ANOTHER', song_id: '1609', prev_lamp: 'NO PLAY', prev_ex_score: null, prev_bp: null, ex_score: 600, lamp: 'CLEAR', bp: 0 },
  ];
  const fetchImpl = async url => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('/A/plays')) return response({ plays });
    if (parsed.pathname.endsWith('/B/plays')) return response({ plays: [] });
    if (parsed.pathname.endsWith('/C/plays')) return response({}, false);
    if (parsed.pathname.includes('/recent')) return response({ rows: parsed.pathname.includes('/sp/') ? [recent[1]] : [recent[0]] });
    return response({ charts: [] });
  };
  const result = await loadPlayClips({ infId: 'A, B, C', releaseTimestamp, videoDurationSec: 60, fetchImpl });
  assert.deepEqual(result.failedIds, ['C']);
  const [improved, repeat, fresh, afterNew, missing] = result.plays;
  assert.deepEqual(improved.improvement, { isNew: false, exDelta: null, lampFrom: 1, lampTo: 3, missDelta: 20 });
  assert.deepEqual(repeat.improvement, { isNew: false, exDelta: null, lampFrom: 3, lampTo: 5, missDelta: 80 });
  assert.deepEqual(fresh.improvement, { isNew: true, exDelta: null, lampFrom: null, lampTo: null, missDelta: null });
  assert.deepEqual(afterNew.improvement, { isNew: false, exDelta: 100, lampFrom: 2, lampTo: 4, missDelta: 10 });
  assert.equal(missing.improvement, null);
  assert.equal(improved.side, 'dp'); assert.equal(fresh.side, 'sp');
  assert.equal(improved.webSongId, 1104); assert.equal(fresh.webSongId, 1609);
  assert.equal(improved.playLogId, plays[1].timestamp.replace(/\D/g, ''));
});
