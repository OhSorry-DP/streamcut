import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { createRunner } from '../lib/runner.js';
import { classifyToolError, redactToolText } from '../lib/tool-errors.js';
import { createJobs } from '../lib/jobs.js';

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {};
  return child;
}

function metadataRunner(stderr, code = 1) {
  const child = fakeChild();
  const runner = createRunner({ spawnImpl: () => {
    process.nextTick(() => {
      child.stderr.end(stderr);
      child.emit('close', code);
    });
    return child;
  }});
  return runner;
}

const sourceUrl = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';

test('metadata bot 응답은 안전한 BOT_CHECK으로 분류한다', async () => {
  await assert.rejects(metadataRunner('Please confirm you are not a bot').metadata(sourceUrl), error => {
    assert.equal(error.code, 'BOT_CHECK');
    assert.equal(error.message.includes('confirm you are not a bot'), false);
    return true;
  });
});

test('metadata 일반 오류는 민감한 stderr를 노출하지 않는다', async () => {
  const runner = metadataRunner('fatal internal failure https://private.invalid/path');
  await assert.rejects(runner.metadata(sourceUrl), error => {
    assert.equal(error.code, 'METADATA_FAILED');
    assert.equal(error.message.includes('private.invalid'), false);
    return true;
  });
});

test('metadata 403과 429는 지정된 오류 코드로 분류한다', async () => {
  for (const [stderr, code] of [['HTTP Error 403: Forbidden', 'ACCESS_DENIED'], ['HTTP Error 429: Too Many Requests', 'RATE_LIMITED']]) {
    await assert.rejects(metadataRunner(stderr).metadata(sourceUrl), error => error.code === code);
  }
});

test('metadata 취소, spawn 실패, timeout을 처리한다', async t => {
  const controller = new AbortController();
  const child = fakeChild();
  const runner = createRunner({ spawnImpl: () => child });
  const pending = runner.metadata(sourceUrl, { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, error => error.code === 'ABORTED');

  await assert.rejects(createRunner({ spawnImpl: () => { const error = new Error('spawn'); error.code = 'ENOENT'; throw error; } })
    .metadata(sourceUrl), error => error.code === 'ENOENT');

  await t.mock.timers.enable({ apis: ['setTimeout'] });
  const timed = createRunner({ spawnImpl: () => fakeChild() }).metadata(sourceUrl);
  await t.mock.timers.tick(45000);
  await assert.rejects(timed, error => error.code === 'TIMEOUT');
});

test('진행률 stderr는 오류 본문으로 분류하지 않는다', async () => {
  await assert.rejects(metadataRunner('[download] 42.0% of 10.00MiB at 1.00MiB/s').metadata(sourceUrl), error => {
    assert.equal(error.code, 'METADATA_FAILED');
    assert.equal(error.message.includes('42.0%'), false);
    return true;
  });
});

test('exit 0의 JS 경고는 성공 결과에 warning으로 남는다', async () => {
  const child = fakeChild();
  const runner = createRunner({ spawnImpl: () => {
    process.nextTick(() => {
      child.stdout.end(JSON.stringify({ id: 'id', title: 'title', duration: 12, formats: [] }));
      child.stderr.end('No supported JavaScript runtime could be found');
      child.emit('close', 0);
    });
    return child;
  }});
  const result = await runner.metadataWithStreams(sourceUrl);
  assert.equal(result.video.videoId, 'id');
  assert.equal(Object.hasOwn(result.video, 'warnings'), false);
  assert.equal(result.warnings[0].code, 'JS_RUNTIME_MISSING');
});

test('혼합 오류 신호는 제한·봇·403을 보존하고 원문은 마스킹되어 작업 상태에 남지 않는다', async () => {
  assert.equal(classifyToolError({ stderr: 'HTTP Error 429 https://user:pass@x.invalid/a C:\\private\\cookie.txt' }).code, 'RATE_LIMITED');
  assert.equal(classifyToolError({ stderr: 'HTTP Error 403 Please confirm you are not a bot https://x.invalid/' }).code, 'BOT_CHECK');
  assert.equal(classifyToolError({ stderr: 'HTTP Error 403 Authorization: Bearer abc123 https://x.invalid/' }).code, 'ACCESS_DENIED');
  assert.equal(classifyToolError({ stderr: 'sign in required; too many requests https://x.invalid/' }).code, 'RATE_LIMITED');
  assert.equal(classifyToolError({ stderr: 'WARNING: No supported JavaScript runtime https://x.invalid/\nETIMEDOUT' }).code, 'NETWORK');
  assert.equal(classifyToolError({ stderr: 'No supported JavaScript runtime https://x.invalid/' }).code, 'JS_RUNTIME_MISSING');
  assert.equal(classifyToolError({ stderr: 'Failed to decrypt cookie database https://x.invalid/' }).code, 'COOKIE_UNAVAILABLE');
  assert.equal(classifyToolError({ stderr: 'Video unavailable https://x.invalid/' }).code, 'SOURCE_UNAVAILABLE');
  assert.equal(classifyToolError({ stderr: 'WARNING: No supported JavaScript runtime https://x.invalid/' }).code, 'TOOL_FAILED');
  assert.equal(classifyToolError({ stderr: 'unknown error https://x.invalid/path C:\\Users\\name\\secret.txt' }).code, 'TOOL_FAILED');
  const redacted = redactToolText('url https://x.invalid/path C:\\Users\\me\\file.mp4 Cookie: abc123 Authorization: Bearer verysecret');
  assert.doesNotMatch(redacted, /x\.invalid|Users\\me|abc123|verysecret/);
  const pathAndQuery = redactToolText('ratio 1/3 and/or ok C:\\Users\\Jane Doe\\tool.exe : failed \\\\server\\share name\\tool.exe : failed\n/private folder/tool : failed\nSet-Cookie: sid=private-value\nquery?token=tok&key=keyval&sig=sigval&cookie=cook&auth=authval');
  assert.match(pathAndQuery, /1\/3 and\/or/);
  assert.match(pathAndQuery, /: failed/);
  assert.doesNotMatch(pathAndQuery, /Jane Doe|share name|private folder|private-value|tok&|keyval|sigval|cook&|authval/);
  assert.ok(redactToolText('x'.repeat(70000)).length <= 65536);

  const timers = new Map(); let timerId = 0, now = 0;
  const store = { document: null, async load() { return { document: { schemaVersion: 1, revision: 0, settings: { outputDir: 'root' }, items: [] } }; }, async save(document) { this.document = structuredClone(document); } };
  const snapshot = { video: { url: sourceUrl, videoId: 'dQw4w9WgXcQ', title: 'title', durationSec: 10 }, timeline: { startSec: 1, endSec: 5, zoom: 1, scrollSec: 0, playheadSec: 1 }, cutMode: 'accurate', format: 'mp4', fileName: 'title' };
  let rejectRun;
  const jobs = createJobs({ store, clock: { now: () => now, setTimeout(fn, ms) { const id = ++timerId; timers.set(id, fn); return id; }, clearTimeout(id) { timers.delete(id); } }, runner: { start() { const done = new Promise((resolve, reject) => { rejectRun = reject; }); return { done, cancel() {} }; } }, uuid: () => '12345678-1234-1234-1234-123456789abc' });
  await jobs.init();
  await jobs.add(snapshot, { outputDir: 'root' });
  rejectRun(Object.assign(new Error('safe message'), { code: 'DOWNLOAD_FAILED', classification: 'TOOL_FAILED', rawStderr: 'secret https://x.invalid/private', elapsedMs: 1000 }));
  await new Promise(resolve => setImmediate(resolve));
  const encoded = JSON.stringify(jobs.list());
  assert.doesNotMatch(encoded, /rawStderr|classification|x\.invalid|secret/);
  await jobs.shutdown();

  const loggedChild = fakeChild(), logEvents = [];
  const loggedRunner = createRunner({ spawnImpl: () => loggedChild, now: () => 100, onLog: entry => logEvents.push(entry) });
  const loggedJob = loggedRunner.start({ id: 'job-log', attempt: 3, snapshot: { video: { url: sourceUrl }, timeline: { startSec: 0, endSec: 5 }, format: 'mp4', cutMode: 'fast' }, execution: { outputDir: 'D:\\output', ffmpegPath: 'ffmpeg' } });
  loggedChild.stderr.end('HTTP Error 429: Too Many Requests https://private.invalid/path');
  loggedChild.emit('close', 1);
  await assert.rejects(loggedJob.done);
  assert.deepEqual(logEvents.map(entry => entry.status), ['start', 'failed']);
  assert.equal(logEvents[1].classification, 'RATE_LIMITED');

  const cancelledChild = fakeChild(), cancelEvents = [];
  const cancelRunner = createRunner({ spawnImpl: () => cancelledChild, onLog: entry => cancelEvents.push(entry) });
  const cancelledJob = cancelRunner.start({ id: 'job-cancel', attempt: 1, snapshot: { video: { url: sourceUrl }, timeline: { startSec: 0, endSec: 5 }, format: 'mp4', cutMode: 'fast' }, execution: { outputDir: 'D:\\output', ffmpegPath: 'ffmpeg' } });
  cancelledJob.cancel();
  cancelledChild.emit('close', 1);
  await assert.rejects(cancelledJob.done);
  assert.deepEqual(cancelEvents.map(entry => entry.status), ['start', 'cancelled']);
  assert.equal(Object.hasOwn(cancelEvents[1], 'raw'), false);

  const spawnEvents = [];
  const spawnRunner = createRunner({ spawnImpl: () => { throw Object.assign(new Error('spawn https://private.invalid/'), { code: 'ENOENT' }); }, onLog: entry => spawnEvents.push(entry) });
  const spawnJob = spawnRunner.start({ id: 'job-spawn', attempt: 1, snapshot: { video: { url: sourceUrl }, timeline: { startSec: 0, endSec: 5 }, format: 'mp4', cutMode: 'fast' }, execution: { outputDir: 'D:\\output', ffmpegPath: 'ffmpeg' } });
  await assert.rejects(spawnJob.done);
  assert.deepEqual(spawnEvents.map(entry => entry.status), ['start', 'spawn-failed']);

  const metadataChild = fakeChild(), metadataEvents = [], controller = new AbortController();
  const metadataRunnerWithLogs = createRunner({ spawnImpl: () => metadataChild, onLog: entry => metadataEvents.push(entry) });
  const metadataPending = metadataRunnerWithLogs.metadata(sourceUrl, { signal: controller.signal });
  controller.abort();
  await assert.rejects(metadataPending, error => error.code === 'ABORTED');
  assert.equal(metadataEvents[0].status, 'cancelled');
  assert.equal(Object.hasOwn(metadataEvents[0], 'raw'), false);

  const mainSource = await readFile(new URL('../main.js', import.meta.url), 'utf8');
  const loggerStart = mainSource.indexOf('function writeDownloadLog(entry) {');
  const loggerEnd = mainSource.indexOf('\n}\nlet useBarrier', loggerStart) + 2;
  assert.ok(loggerStart >= 0 && loggerEnd > loggerStart);
  let logBytes = Buffer.alloc(0);
  let logReads = 0;
  const fakeFs = {
    async stat() { if (!logBytes.length) throw Object.assign(new Error('missing'), { code: 'ENOENT' }); return { size: logBytes.length }; },
    async readFile() { logReads++; if (!logBytes.length) throw Object.assign(new Error('missing'), { code: 'ENOENT' }); return logBytes; },
    async appendFile(_name, bytes) { logBytes = Buffer.concat([logBytes, Buffer.from(bytes)]); },
    async writeFile(_name, bytes) { logBytes = Buffer.from(bytes); },
  };
  const logger = vm.runInNewContext(`${mainSource.slice(loggerStart, loggerEnd)}\nwriteDownloadLog;`, {
    Buffer, Date, fs: fakeFs, stat: fakeFs.stat.bind(fakeFs), mkdir: async () => {}, redactToolText, logDir: 'logs', downloadLogPath: 'logs/download.log', maxLogBytes: 2 * 1024 * 1024, logQueue: Promise.resolve(),
  });
  for (let index = 0; index < 40; index++) await logger({ jobId: `job-${index}`, attempt: 2, phase: 'downloading', elapsedMs: index, progress: 0, raw: 'x'.repeat(65536) });
  assert.ok(logBytes.length <= 2 * 1024 * 1024);
  assert.ok(logReads > 0 && logReads < 40);
  const logText = logBytes.toString('utf8');
  assert.doesNotMatch(logText, /verysecret/);
  for (const line of logText.trim().split('\n')) assert.ok(Buffer.byteLength(JSON.parse(line).raw || '', 'utf8') <= 65536);
});
