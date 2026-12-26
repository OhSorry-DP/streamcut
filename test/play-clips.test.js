import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateClipRange, loadPlayClips } from '../lib/play-clips.js';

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
  const responses = [
    { plays: [play] },
    { charts: [{ diff: 'ANOTHER', physical: { features: { NOTES: { duration: 240 } } } }] },
  ];
  const urls = [];
  const fetchImpl = async url => {
    urls.push(url);
    const payload = responses.shift();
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
  assert.match(urls[1], /diff=ANOTHER/);
});
