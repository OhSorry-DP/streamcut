import { app, BrowserWindow, dialog, ipcMain, Menu, shell } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { access, stat, mkdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createStore } from './lib/store.js';
import { startServer } from './lib/server.js';
import { createJobs } from './lib/jobs.js';
import { createRunner } from './lib/runner.js';
import { normalizeYouTubeUrl } from './lib/yt-args.js';
import { normalizeFileName, validateSnapshot as validateStateSnapshot } from './lib/queue-state.js';
import updaterPkg from 'electron-updater';
import { createUpdater, getLegacyUserDataPath } from './lib/updater.js';
import fs from 'node:fs/promises';
import { createYtdlpUpdater, createManagedTool } from './lib/ytdlp-updater.js';
import { createFfmpegDescriptor } from './lib/ffmpeg-tool.js';
import { safeToolError, redactToolText } from './lib/tool-errors.js';
import { createPreviewStream } from './lib/preview-stream.js';
import { loadPlayClips, parseInfIds, resolveWebSongId } from './lib/play-clips.js';

const { autoUpdater } = updaterPkg;

// 표시 이름을 바꿔도 기존 설정·대기열과 관리 도구를 계속 읽도록 데이터 폴더를 고정한다.
// 개발·검증에서 --user-data-dir 를 명시했으면 그 경로를 존중한다(실제 사용자 데이터를 건드리지 않기 위해).
if (!app.commandLine.hasSwitch('user-data-dir')) app.setPath('userData', getLegacyUserDataPath(app.getPath('appData')));

const root = path.dirname(fileURLToPath(import.meta.url));
const formats = new Set(['mkv', 'mp4']);
const cutModes = new Set(['fast', 'accurate']);
const defaults = { ytDlpPath: 'yt-dlp', ffmpegPath: 'ffmpeg', outputDir: path.join(app.getPath('videos'), 'ytcut'), cutMode: 'accurate', format: 'mp4', autoUpdateYtDlp: true, autoUpdateFfmpeg: false, previewResolution: 480, alwaysUseLocalPlayer: true };
const toolContext = new AsyncLocalStorage();
const toolUses = new Set(), toolChildren = new Set();
const probeCache = new Map();
const logDir = path.join(app.getPath('userData'), 'logs');
const downloadLogPath = path.join(logDir, 'download.log');
const maxLogBytes = 2 * 1024 * 1024;
let logQueue = Promise.resolve();
function writeDownloadLog(entry) {
  const operation = logQueue.then(async () => {
    try {
      await mkdir(logDir, { recursive: true });
      let raw;
      if (entry.raw != null) {
        const rawBytes = Buffer.from(redactToolText(String(entry.raw)), 'utf8');
        let start = Math.max(0, rawBytes.length - 65536);
        while (start < rawBytes.length && (rawBytes[start] & 0xc0) === 0x80) start++;
        raw = rawBytes.subarray(start).toString('utf8');
      }
      const row = { time: new Date().toISOString(), ...entry, raw };
      const line = Buffer.from(`${JSON.stringify(row)}\n`, 'utf8');
      const info = await stat(downloadLogPath).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      if (!info || info.size + line.length <= maxLogBytes) {
        await fs.appendFile(downloadLogPath, line);
        return;
      }
      const old = await fs.readFile(downloadLogPath);
      const joined = Buffer.concat([old, line]);
      if (joined.length <= maxLogBytes) await fs.appendFile(downloadLogPath, line);
      else {
        let start = joined.length - maxLogBytes;
        while (start < joined.length && joined[start] !== 0x0a) start++;
        await fs.writeFile(downloadLogPath, joined.subarray(Math.min(joined.length, start + 1)));
      }
    } catch { /* 로그 실패는 작업에 영향을 주지 않는다. */ }
  });
  logQueue = operation.catch(() => {});
  return operation;
}
let useBarrier = null, gateTail = Promise.resolve(), toolRevision = 0;
function trackedSpawn(...args) {
  const child = spawn(...args);
  let finish;
  const ended = new Promise(resolve => { finish = resolve; });
  toolChildren.add(ended);
  child.once('close', () => { toolChildren.delete(ended); finish(); });
  return child;
}
async function withToolUse(_toolId, callback) {
  if (toolContext.getStore()) return callback();
  while (useBarrier) await useBarrier;
  let finish;
  const ended = new Promise(resolve => { finish = resolve; });
  toolUses.add(ended);
  try { return await toolContext.run({ lease: true }, callback); }
  finally { toolUses.delete(ended); finish(); }
}
function sharedGate(callback, context = {}) {
  const run = async () => {
    if (!context.replacement || jobs.list().some(item => ['running', 'waiting'].includes(item.status))) return callback();
    let release;
    useBarrier = new Promise(resolve => { release = resolve; });
    try {
      return await preview.withToolsSuspended(async () => {
        let timer;
        try {
          const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(invalid('REPLACE_BUSY', '실행 중인 도구가 끝나지 않아 적용을 보류했습니다.')), 5000); });
          while (toolUses.size || toolChildren.size) await Promise.race([Promise.all([...toolUses, ...toolChildren]), deadline]);
        } finally { clearTimeout(timer); }
        return toolContext.run({ replacement: true }, callback);
      });
    } finally { useBarrier = null; release(); }
  };
  const result = gateTail.then(run);
  gateTail = result.catch(() => {});
  return result;
}
const runner = createRunner({ spawnImpl: trackedSpawn, onLog: writeDownloadLog });
function probeCommand(binary, key) {
  const requested = binary;
  return stat(binary).then(info => {
    if (info.isDirectory()) binary = path.join(binary, process.platform === 'win32' ? `${key === 'ffmpeg' ? 'ffmpeg' : 'yt-dlp'}.exe` : key);
  }).catch(() => {}).then(() => {
    const infoPromise = stat(binary).catch(() => null);
    return infoPromise.then(info => {
      const hasIdentity = path.isAbsolute(binary) && info?.isFile();
      const cacheKey = hasIdentity ? `${binary}:${info.size}:${info.mtimeMs}` : requested;
      const cached = probeCache.get(cacheKey);
      if (cached && (hasIdentity || Date.now() - cached.at < 30000)) return cached.value;
      return probeCommandUncached(binary, key).then(value => { if (value.usable) probeCache.set(cacheKey, { value, at: Date.now() }); return value; });
    });
  });
}
function probeCommandUncached(binary, key) {
  return withToolUse(key, () => new Promise(resolve => {
    let settled = false, output = '', child;
    const finish = ok => { if (settled) return; settled = true; clearTimeout(timer); resolve({ usable: ok, version: ok ? output.trim().split('\n')[0] : null, capabilities: [] }); };
    const timer = setTimeout(() => { finish(false); child?.kill(); }, 5000);
    try {
      stat(binary).catch(() => null).then(info => {
      if (settled) return;
      child = trackedSpawn(key === 'ffmpeg' && info?.isDirectory() ? path.join(binary, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg') : binary, [key === 'ytDlp' ? '--version' : '-version'], { shell: false, windowsHide: true });
      child.stdout.on('data', data => { output = (output + data).slice(0, 4096); });
      child.on('error', () => finish(false)); child.on('close', code => finish(code === 0));
      }).catch(() => finish(false));
    } catch { finish(false); }
  }));
}
async function selectTools() {
  const [ytDlp, ffmpeg] = await Promise.all([ytdlpUpdater.effective(), effectiveFfmpeg()]);
  return { ytDlp, ffmpeg };
}
function checkTools(selected) {
  return Object.fromEntries(['ytDlp', 'ffmpeg'].map(id => [id, { ok: selected[id].usable, version: selected[id].version }]));
}
let window;
let store;
let settings;
let jobs;
let server;
let mainURL;
let quitting = false;
let shutdownPromise;
let updater;
let ytdlpUpdater;
let ffmpegUpdater;
let toolsReady = false, uiBootstrapped = false, readinessOperation;
const preview = createPreviewStream({
  getYtdlpPath: async () => (await ytdlpUpdater.effective()).path,
  getFfmpegPath: async () => (await effectiveFfmpeg()).path,
});
async function effectiveFfmpeg() {
  const selected = await ffmpegUpdater.effective();
  if ((await stat(selected.path).catch(() => null))?.isDirectory()) selected.path = path.join(selected.path, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  return selected;
}
function executionSettings(selected) {
  return { ...Object.fromEntries(Object.keys(defaults).map(key => [key, settings[key]])), ytDlpPath: selected.ytDlp.path, ffmpegPath: selected.ffmpeg.path };
}
function toolStates() {
  return { revision: toolRevision, ytDlp: ytdlpUpdater.getState(), ffmpeg: ffmpegUpdater.getState() };
}
function publishTools() {
  ++toolRevision;
  if (ytdlpUpdater && ffmpegUpdater && window && !window.isDestroyed()) window.webContents.send('tools:changed', toolStates());
}
function reconcileTools() {
  if (readinessOperation) return readinessOperation;
  readinessOperation = (async () => {
    if (quitting || shutdownPromise) return;
    const tools = checkTools(await selectTools());
    toolsReady = tools.ytDlp.ok && tools.ffmpeg.ok;
    if (toolsReady) await jobs.resume();
    else if (uiBootstrapped && !tools.ffmpeg.ok) await ffmpegUpdater.ensureInstalled();
  })().finally(() => { readinessOperation = null; });
  return readinessOperation;
}
const metadataCache = new Map();
const clipRequests = new Map();
let settingsSaveQueue = Promise.resolve();
let queueActivitySignature = '';
function serializeSettingsSave(operation) {
  const result = settingsSaveQueue.then(operation);
  settingsSaveQueue = result.catch(() => {});
  return result;
}

function invalid(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

const RENAME_MESSAGES = {
  INVALID_FILE_NAME: '파일명이 올바르지 않습니다. \\ / : * ? " < > | 문자와 확장자는 쓸 수 없고 120자 이하여야 합니다.',
  OUTPUT_NAME_CONFLICT: '같은 이름의 파일이 이미 있어 이름을 바꾸지 못했습니다.',
  NOT_RENAMABLE: '다운로드 중인 항목은 이름을 바꿀 수 없습니다.',
  NO_OUTPUT_FILE: '파일이 없어 이름을 바꿀 수 없습니다.',
  INVALID_QUEUE_ID: '대기열에서 항목을 찾지 못했습니다.',
};

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function executable(value, label) {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || /[\0\r\n]/.test(value) || /\.(cmd|bat)$/i.test(value)) {
    throw invalid('INVALID_SETTINGS', `${label}: 실행 파일 또는 PATH 명령 이름을 지정하세요.`);
  }
  if (path.isAbsolute(value)) {
    if (!/\.exe$/i.test(value) || !(await stat(value).catch(() => null))?.isFile()) throw invalid('INVALID_SETTINGS', `${label}: 유효한 exe 파일이 필요합니다.`);
    await access(value, constants.X_OK).catch(() => { throw invalid('INVALID_SETTINGS', `${label}: 실행 파일에 접근할 수 없습니다.`); });
  } else if (!/^[\w.-]+$/.test(value)) {
    throw invalid('INVALID_SETTINGS', `${label}: 절대 경로나 PATH 명령 이름이 필요합니다.`);
  }
  return value;
}

async function validateSettings(value) {
  if (record(value)) value = { ...value, autoUpdateFfmpeg: value.autoUpdateFfmpeg === undefined ? defaults.autoUpdateFfmpeg : value.autoUpdateFfmpeg, previewResolution: value.previewResolution === undefined ? defaults.previewResolution : value.previewResolution, alwaysUseLocalPlayer: value.alwaysUseLocalPlayer === undefined ? defaults.alwaysUseLocalPlayer : value.alwaysUseLocalPlayer };
  validatePreviewSettings(value);
  if (record(value)) value = { ...value, outputDir: value.outputDir === undefined || value.outputDir === '' ? defaults.outputDir : value.outputDir };
  if (!record(value) || typeof value.autoUpdateYtDlp !== 'boolean' || typeof value.autoUpdateFfmpeg !== 'boolean') throw invalid('INVALID_SETTINGS', '자동 업데이트 설정은 참 또는 거짓이어야 합니다.');
  if (!record(value) || !formats.has(value.format) || !cutModes.has(value.cutMode)) throw invalid('INVALID_SETTINGS', 'format은 mkv 또는 mp4, cutMode는 fast 또는 accurate여야 합니다.');
  await executable(value.ytDlpPath, 'yt-dlp');
  if (!(path.isAbsolute(value.ffmpegPath) && (await stat(value.ffmpegPath).catch(() => null))?.isDirectory())) await executable(value.ffmpegPath, 'ffmpeg');
  if (typeof value.outputDir === 'string' && path.isAbsolute(value.outputDir) && !/[\0\r\n]/.test(value.outputDir)) await mkdir(value.outputDir, { recursive: true });
  if (typeof value.outputDir !== 'string' || /[\0\r\n]/.test(value.outputDir) || !path.isAbsolute(value.outputDir) || !(await stat(value.outputDir).catch(() => null))?.isDirectory()) throw invalid('INVALID_SETTINGS', 'outputDir은 존재하는 절대 폴더 경로여야 합니다.');
  await access(value.outputDir, constants.W_OK).catch(() => { throw invalid('INVALID_SETTINGS', '출력 폴더에 쓸 수 없습니다.'); });
  return { ...settings, ...Object.fromEntries(Object.keys(defaults).map(key => [key, value[key]])) };
}

function validatePreviewSettings(value) {
  if (!record(value) || ![360, 480, 720].includes(value.previewResolution) || typeof value.alwaysUseLocalPlayer !== 'boolean') throw invalid('INVALID_SETTINGS', '미리보기 해상도는 360, 480, 720이며 항상 대체 플레이어 사용은 참 또는 거짓이어야 합니다.');
}

async function migrateSettings() {
  const next = { ...settings };
  for (const key of ['autoUpdateYtDlp', 'autoUpdateFfmpeg', 'previewResolution', 'alwaysUseLocalPlayer']) {
    if (next[key] === undefined) next[key] = defaults[key];
  }
  if (typeof next.autoUpdateYtDlp !== 'boolean' || typeof next.autoUpdateFfmpeg !== 'boolean') throw invalid('INVALID_SETTINGS', '저장된 자동 업데이트 설정이 올바르지 않습니다.');
  validatePreviewSettings(next);
  if (!isDeepStrictEqual(next, settings)) await jobs.saveSettings(next);
  settings = next;
}

function authorize(event) {
  if (quitting || shutdownPromise || !window || window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw invalid('UNAUTHORIZED', '허용되지 않은 IPC 요청입니다.');
  let actual;
  try { actual = new URL(event.senderFrame.url); } catch { throw invalid('UNAUTHORIZED', '허용되지 않은 IPC 요청입니다.'); }
  const expected = new URL(mainURL);
  if (actual.origin !== expected.origin || actual.pathname !== expected.pathname || actual.search !== expected.search) throw invalid('UNAUTHORIZED', '허용되지 않은 IPC 요청입니다.');
}

function handle(channel, callback) {
  ipcMain.handle(channel, async (event, input) => {
    try {
      authorize(event);
      return { ok: true, value: await callback(input) };
    } catch (error) {
      return { ok: false, error: { code: error.code || 'OPERATION_FAILED', message: error.code ? error.message : '작업을 완료하지 못했습니다. 도구 설정과 출력 경로를 확인하세요.' } };
    }
  });
}

function validateSnapshot(snapshot) {
  if (!record(snapshot) || !formats.has(snapshot.format) || !cutModes.has(snapshot.cutMode) || !record(snapshot.video) || !record(snapshot.timeline)) throw invalid('INVALID_SNAPSHOT', '영상, 구간, cutMode와 format이 필요합니다.');
  snapshot = structuredClone(snapshot);
  try { snapshot.fileName = normalizeFileName(snapshot.fileName, snapshot.video.title); }
  catch (error) { if (error.code === 'INVALID_FILE_NAME') throw error; throw invalid('INVALID_FILE_NAME', error.message); }
  const { startSec, endSec } = snapshot.timeline;
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec <= startSec) throw invalid('INVALID_SNAPSHOT', '잘라낼 구간이 올바르지 않습니다.');
  try { validateStateSnapshot(snapshot); } catch (error) { if (error.code === 'INVALID_FILE_NAME') throw error; throw invalid('INVALID_SNAPSHOT', '영상과 타임라인이 올바르지 않습니다.'); }
  const cached = metadataCache.get(snapshot.video.videoId);
  if (!cached || !isDeepStrictEqual(cached, snapshot.video) || !Number.isFinite(cached.durationSec) || endSec > cached.durationSec) throw invalid('INVALID_SNAPSHOT', '현재 세션에서 확인한 영상과 구간이 필요합니다.');
  return snapshot;
}

function installIPC() {
  handle('preview:prepare', input => {
    const maxHeight = input?.previewResolution === undefined ? settings.previewResolution : input.previewResolution;
    if (![360, 480, 720].includes(maxHeight)) throw invalid('INVALID_PREVIEW_RESOLUTION', '미리보기 해상도는 360, 480, 720이어야 합니다.');
    return preview.prepare(input?.videoId, maxHeight);
  });
  const updateHandle = (channel, callback) => handle(channel, input => {
    if (!record(input) || Object.keys(input).length) throw invalid('INVALID_UPDATE_REQUEST', '업데이트 요청이 올바르지 않습니다.');
    return callback();
  });
  updateHandle('update:state', () => updater.getState());
  updateHandle('update:check', () => { void updater.check(true); return updater.getState(); });
  updateHandle('update:download', () => updater.download());
  updateHandle('update:install', () => updater.install());
  updateHandle('ytdlp:state', () => ytdlpUpdater.getState());
  updateHandle('ytdlp:check', () => { void ytdlpUpdater.check(true); return ytdlpUpdater.getState(); });
  function toolRequest(input, keys) {
    if (!record(input) || Object.keys(input).length !== keys.length || keys.some(key => !Object.hasOwn(input, key))) throw invalid('INVALID_TOOL_REQUEST', '도구 요청이 올바르지 않습니다.');
    if (keys.includes('toolId') && !['ytDlp', 'ffmpeg'].includes(input.toolId)) throw invalid('INVALID_TOOL_REQUEST', '도구 종류가 올바르지 않습니다.');
    return input.toolId === 'ytDlp' ? ytdlpUpdater : ffmpegUpdater;
  }
  handle('tools:state', input => { toolRequest(input, []); return toolStates(); });
  handle('tools:check', input => {
    const tool = toolRequest(input, ['toolId']);
    void tool.check(true, { downloadAllowed: false });
    return toolStates();
  });
  handle('tools:download', async input => {
    const tool = toolRequest(input, ['toolId', 'candidateId', 'acknowledgedBytes']);
    const state = tool.getState();
    if (typeof input.candidateId !== 'string' || !Number.isSafeInteger(input.acknowledgedBytes) || input.acknowledgedBytes <= 0 || input.candidateId !== state.candidateId || input.acknowledgedBytes !== state.downloadBytes || !state.canDownload) throw invalid('INVALID_TOOL_REQUEST', '다운로드 후보와 표시한 크기를 다시 확인하세요.');
    if (!uiBootstrapped || !window.isVisible()) throw invalid('INVALID_TOOL_REQUEST', '도구 크기 안내를 확인한 뒤 다시 시도하세요.');
    await tool.download(input);
    await reconcileTools();
    return toolStates();
  });
  handle('app:bootstrap', async () => {
    const tools = checkTools(await selectTools());
    if (!uiBootstrapped) {
      uiBootstrapped = true;
      ffmpegUpdater.start();
      void reconcileTools().catch(() => {});
    }
    return { settings: structuredClone(settings), items: jobs.list(), revision: jobs.revision, tools, toolStates: toolStates() };
  });
  handle('settings:save', input => serializeSettingsSave(async () => {
    const latest = settings;
    const next = await validateSettings(input);
    if (Object.hasOwn(latest, 'infId')) next.infId = latest.infId;
    else delete next.infId;
    await jobs.saveSettings(next);
    settings = next;
    probeCache.clear();
    await ytdlpUpdater.refreshSettings();
    await ffmpegUpdater.refreshSettings();
    publishTools();
    await reconcileTools();
    return structuredClone(settings);
  }));
  handle('settings:save-inf-id', input => serializeSettingsSave(async () => {
    if (!record(input) || typeof input.infId !== 'string') throw invalid('INVALID_INF_ID', 'INF ID는 영문과 숫자 1~64자로, 여러 개면 쉼표로 구분해 5개까지 입력하세요.');
    let ids;
    try { ids = parseInfIds(input.infId); } catch (error) { throw invalid(error.code, error.message); }
    const next = { ...settings, infId: ids.join(', ') };
    await jobs.saveSettings(next);
    settings = next;
    return { infId: settings.infId };
  }));
  handle('clips:load', async input => {
    const validRequestId = typeof input?.requestId === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.requestId);
    if (!record(input) || !validRequestId || typeof input.videoId !== 'string') {
      throw invalid('INVALID_REQUEST', '요청이 올바르지 않습니다.');
    }
    const infId = typeof input.infId === 'string' ? input.infId : '';
    try { if (!parseInfIds(infId).length) throw invalid('INVALID_INF_ID', 'INF ID는 영문과 숫자 1~64자로, 여러 개면 쉼표로 구분해 5개까지 입력하세요.'); }
    catch (error) { throw invalid(error.code || 'INVALID_INF_ID', error.message); }
    const video = metadataCache.get(input.videoId);
    if (!video) {
      throw invalid('CLIPS_VIDEO', '영상을 다시 불러와 주세요.');
    }
    if (!(Number.isFinite(video.releaseTimestamp) && video.releaseTimestamp > 0)) {
      throw invalid('CLIPS_NO_START', '방송 시작 시각이 없어 클립 후보를 만들 수 없습니다.');
    }
    clipRequests.get(input.requestId)?.abort();
    const controller = new AbortController();
    clipRequests.set(input.requestId, controller);
    try {
      const result = await loadPlayClips({
        infId,
        releaseTimestamp: video.releaseTimestamp,
        videoDurationSec: video.durationSec,
        signal: controller.signal,
      });
      if (controller.signal.aborted) {
        throw invalid('ABORTED', '후보 조회가 취소되었습니다.');
      }
      return { requestId: input.requestId, plays: result.plays, failedIds: result.failedIds };
    } catch (error) {
      if (error.code === 'ABORTED') {
        throw invalid('ABORTED', '후보 조회가 취소되었습니다.');
      }
      if (error.code === 'INVALID_INF_ID') throw invalid(error.code, error.message);
      throw invalid('PLAYS_FAILED', '플레이 기록을 불러오지 못했습니다.');
    } finally {
      if (clipRequests.get(input.requestId) === controller) clipRequests.delete(input.requestId);
    }
  });
  handle('clips:cancel', input => {
    if (!record(input) || typeof input.requestId !== 'string') {
      throw invalid('INVALID_REQUEST', '요청이 올바르지 않습니다.');
    }
    const controller = clipRequests.get(input.requestId);
    if (controller) controller.abort();
    return { cancelled: !!controller };
  });
  handle('clips:open', async input => {
    if (!record(input) || !['song', 'play'].includes(input.kind) || !/^[A-Za-z0-9]{1,64}$/.test(input.infId || '') || !['dp', 'sp'].includes(input.side)) throw invalid('INVALID_CLIP', '곡 기록을 열 수 없습니다.');
    const allowedKeys = input.kind === 'song' ? ['kind', 'infId', 'side', 'diff', 'webSongId', 'textageSongId'] : ['kind', 'infId', 'side', 'playLogId'];
    if (Object.keys(input).length !== allowedKeys.length || Object.keys(input).some(key => !allowedKeys.includes(key))) throw invalid('INVALID_CLIP', '곡 기록을 열 수 없습니다.');
    let target;
    if (input.kind === 'song') {
      if (!['NORMAL', 'HYPER', 'ANOTHER', 'LEGGENDARIA'].includes(input.diff) || !(input.textageSongId == null || /^[A-Za-z0-9_-]{1,64}$/.test(input.textageSongId))) throw invalid('INVALID_CLIP', '곡 기록을 열 수 없습니다.');
      let songId = input.webSongId;
      if (songId !== null && songId !== undefined && (!Number.isSafeInteger(songId) || songId <= 0)) throw invalid('INVALID_CLIP', '곡 기록을 열 수 없습니다.');
      if (songId == null && input.textageSongId) {
        try { songId = await resolveWebSongId({ textageSongId: input.textageSongId, diff: input.diff }); }
        catch { throw invalid('SONG_UNAVAILABLE', '곡 기록을 열 수 없습니다.'); }
      }
      if (!Number.isSafeInteger(songId) || songId <= 0) throw invalid('INVALID_CLIP', '곡 기록을 열 수 없습니다.');
      target = `https://iidx.in/${input.side}/user/${input.infId}/song/${songId}/${input.diff}`;
    } else {
      if (!/^\d{17}$/.test(input.playLogId || '')) throw invalid('INVALID_CLIP', '곡 기록을 열 수 없습니다.');
      target = `https://iidx.in/${input.side}/user/${input.infId}/play/plays/${input.playLogId}`;
    }
    await shell.openExternal(target);
    return { opened: true };
  });
  handle('video:metadata', async input => {
    let normalized;
    try { normalized = normalizeYouTubeUrl(input?.url); } catch { throw invalid('INVALID_URL', 'YouTube 주소가 필요합니다.'); }
    if (typeof input?.requestId !== 'string') throw invalid('INVALID_REQUEST', 'requestId가 필요합니다.');
    let video, formats, warnings;
    try {
      ({ video, formats, warnings } = await withToolUse('ytDlp', async () => {
        const selected = await selectTools();
        const tools = checkTools(selected);
        if (!tools.ytDlp.ok) throw invalid('TOOL_NOT_READY', '도구 설치가 끝난 뒤 다시 시도해 주세요.');
        return runner.metadataWithStreams(normalized, executionSettings(selected));
      }));
    } catch (error) {
      if (error.code === 'TOOL_NOT_READY') throw error;
      const safe = safeToolError(error);
      throw invalid(safe.code, safe.message);
    }
    if (video.videoId !== new URL(normalized).searchParams.get('v')) throw invalid('INVALID_METADATA', '영상 ID가 일치하지 않습니다.');
    metadataCache.set(video.videoId, structuredClone(video));
    preview.cacheFormats(video.videoId, formats);
    return { requestId: input.requestId, video, ...(Array.isArray(warnings) ? { warnings: warnings.map(safeToolError) } : {}) };
  });
  handle('queue:add', async input => {
    const snapshot = validateSnapshot(input?.snapshot);
    return sharedGate(async () => {
      const selected = await selectTools();
      const tools = checkTools(selected);
      if (!toolsReady || !tools.ytDlp.ok || !tools.ffmpeg.ok) throw invalid('TOOL_NOT_READY', '도구 설치가 끝난 뒤 다시 시도해 주세요.');
      return jobs.add(snapshot, executionSettings(selected));
    });
  });
  handle('queue:retry', async input => sharedGate(async () => {
    const tools = checkTools(await selectTools());
    if (!toolsReady || !tools.ytDlp.ok || !tools.ffmpeg.ok) throw invalid('TOOL_NOT_READY', '도구 설치가 끝난 뒤 다시 시도해 주세요.');
    return jobs.retry(input?.id);
  }));
  handle('queue:rename', async input => {
    if (!record(input) || typeof input.id !== 'string' || typeof input.fileName !== 'string') throw invalid('INVALID_REQUEST', '이름 변경 요청이 올바르지 않습니다.');
    try { return await jobs.rename(input.id, input.fileName); }
    catch (error) {
      const code = error instanceof RangeError && error.message === 'INVALID_FILE_NAME' ? 'INVALID_FILE_NAME' : error?.code;
      if (RENAME_MESSAGES[code]) throw invalid(code, RENAME_MESSAGES[code]);
      throw error;
    }
  });
  handle('queue:open-file', async input => jobs.openFile(input?.id));
  handle('queue:delete-file', async input => jobs.deleteFile(input?.id));
  handle('queue:remove', async input => jobs.remove(input?.id));
  handle('queue:cancel', async input => {
    if (typeof input?.id !== 'string') throw invalid('INVALID_QUEUE_ID', '큐 항목 ID가 필요합니다.');
    return jobs.cancel(input.id);
  });
  handle('settings:choose-output', async () => {
    const result = await dialog.showOpenDialog(window, { properties: ['openDirectory', 'createDirectory'], defaultPath: settings.outputDir });
    return { outputDir: result.canceled ? null : result.filePaths[0] };
  });
  handle('queue:open-output', async input => {
    const target = await jobs.resolveOpenOutput(input?.id);
    if (target?.kind === 'file') {
      try { shell.showItemInFolder(target.path); }
      catch { throw invalid('OPEN_OUTPUT_FAILED', '출력 파일을 열지 못했습니다.'); }
      return { opened: true };
    }
    if (!target || target.kind !== 'folder') throw invalid('INVALID_QUEUE_ID', '큐 항목이 없습니다.');
    let error;
    try { error = await shell.openPath(target.path); }
    catch { throw invalid('OPEN_OUTPUT_FAILED', '출력 폴더를 열지 못했습니다. 경로를 확인하세요.'); }
    if (error) throw invalid('OPEN_OUTPUT_FAILED', '출력 폴더를 열지 못했습니다. 경로를 확인하세요.');
    return { opened: true };
  });
  handle('queue:refresh-files', async input => {
    if (!record(input) || Object.keys(input).length) throw invalid('INVALID_UPDATE_REQUEST', '파일 확인 요청은 빈 객체여야 합니다.');
    await jobs.refreshCompletedFiles();
    return { checked: true };
  });
}

async function createWindow() {
  Menu.setApplicationMenu(null); // 상단 메뉴바 제거
  window = new BrowserWindow({ width: 1200, height: 850, icon: path.join(root, 'build', 'icon.png'), webPreferences: { preload: path.join(root, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
  const contents = window.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (event, url) => { if (url !== mainURL) event.preventDefault(); });
  contents.on('will-frame-navigate', event => {
    if (event.isMainFrame && event.url !== mainURL) event.preventDefault();
  });
  contents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  contents.session.setPermissionCheckHandler(() => false);
  contents.session.webRequest.onBeforeSendHeaders({ urls: ['https://www.youtube.com/embed/*', 'https://www.youtube-nocookie.com/embed/*'] }, (details, callback) => {
    const headers = { ...details.requestHeaders };
    if (details.webContentsId === contents.id && !Object.keys(headers).some(key => key.toLowerCase() === 'referer')) headers.Referer = `${new URL(mainURL).origin}/`;
    callback({ requestHeaders: headers });
  });
  window.on('closed', () => { window = undefined; metadataCache.clear(); });
  window.on('focus', () => {
    if (!window || window.isDestroyed() || quitting || shutdownPromise) return;
    void jobs.refreshCompletedFiles().catch(error => console.error('Queue file refresh:', error.code || error.message));
  });
  await window.loadURL(mainURL);
}

async function initialize() {
  await mkdir(app.getPath('userData'), { recursive: true });
  await mkdir(defaults.outputDir, { recursive: true });
  store = createStore(path.join(app.getPath('userData'), 'state.json'));
  server = await startServer(root, { preview });
  mainURL = new URL('/renderer/index.html', server.origin).href;
  if (new URL(mainURL).protocol !== 'http:' || new URL(mainURL).hostname !== '127.0.0.1') throw invalid('INVALID_SERVER', '로컬 HTTP 서버 주소가 필요합니다.');
  jobs = createJobs({ store, runner, uuid: randomUUID, startPaused: true, fileActions: {
    openPath: target => shell.openPath(target),
    trashItem: target => shell.trashItem(target),
    confirmDelete: async () => {
      const result = await dialog.showMessageBox(window, {
        type: 'question', message: '파일을 휴지통으로 보낼까요?',
        buttons: ['확인', '취소'], defaultId: 1, cancelId: 1, noLink: true,
      });
      return result.response === 0;
    },
  }, onChange: (payload, error) => {
    if (error) { console.error('Queue persistence:', error.code || error.message); return; }
    if (window && !window.isDestroyed()) window.webContents.send('queue:changed', payload);
    void ytdlpUpdater?.queueChanged();
    void ffmpegUpdater?.queueChanged();
    const activity = payload.items.filter(item => ['running', 'waiting'].includes(item.status)).map(item => `${item.id}:${item.status}:${item.retryAt ?? ''}`).join('|');
    if (activity !== queueActivitySignature) {
      queueActivitySignature = activity;
      if (ytdlpUpdater && ffmpegUpdater) void reconcileTools().catch(() => {});
    }
  } });
  await jobs.init(defaults);
  settings = jobs.getSettings();
  await migrateSettings();
  ytdlpUpdater = createYtdlpUpdater({
    fetch: globalThis.fetch, spawn: trackedSpawn, fs, jobs, getSettings: () => settings, sharedGate, withToolUse,
    managedPath: path.join(app.getPath('userData'), 'bin', 'yt-dlp.exe'),
    onChange: state => {
      if (['installed', 'updated'].includes(state.status)) probeCache.clear();
      if (window && !window.isDestroyed()) window.webContents.send('ytdlp:changed', state);
      publishTools();
      if (['installed', 'updated'].includes(state.status)) void reconcileTools().catch(() => {});
    },
  });
  const managedFfmpeg = path.join(app.getPath('userData'), 'bin', 'ffmpeg.exe');
  const ffmpegDescriptor = createFfmpegDescriptor({ fetch: globalThis.fetch, spawn: trackedSpawn, fs: { promises: fs }, stageRoot: path.join(app.getPath('userData'), 'bin') });
  const managedProbe = ffmpegDescriptor.probe;
  // 기존 PATH와 사용자 지정 도구는 관리 릴리즈 브랜치에 종속시키지 않는다.
  ffmpegDescriptor.probe = file => file === managedFfmpeg ? managedProbe(file) : probeCommand(file, 'ffmpeg');
  ffmpegUpdater = createManagedTool({
    fetch: globalThis.fetch, spawn: trackedSpawn, fs, jobs, getSettings: () => settings, sharedGate, withToolUse,
    descriptor: ffmpegDescriptor, managedPath: managedFfmpeg,
    onChange: state => {
      if (['installed', 'updated'].includes(state.status)) probeCache.clear();
      publishTools();
      if (['installed', 'updated'].includes(state.status)) void reconcileTools().catch(() => {});
    },
  });
  await ytdlpUpdater.refreshSettings();
  await ffmpegUpdater.refreshSettings();
  await reconcileTools();
  updater = createUpdater({
    autoUpdater, currentVersion: app.getVersion(), isPackaged: app.isPackaged,
    portable: Boolean(process.env.PORTABLE_EXECUTABLE_FILE),
    openExternal: url => shell.openExternal(url),
    onChange: state => { if (window && !window.isDestroyed()) window.webContents.send('update:changed', state); },
    hasActiveJobs: () => jobs.list().some(item => ['running', 'waiting'].includes(item.status)),
    confirmInstall: async () => {
      const result = await dialog.showMessageBox(window, {
        type: 'question', message: '진행 중인 다운로드가 있습니다. 지금 설치하면 중단됩니다. 계속할까요?',
        buttons: ['설치', '취소'], defaultId: 1, cancelId: 1, noLink: true,
      });
      return result.response === 0;
    },
    prepareInstall: async () => {
      try { await shutdown(); quitting = true; }
      catch (error) { shutdownPromise = undefined; throw error; }
    },
  });
  installIPC();
  await createWindow();
  updater.start();
  ytdlpUpdater.start();
}

app.on('second-instance', () => {
  if (window && !window.isDestroyed()) { if (window.isMinimized()) window.restore(); window.show(); window.focus(); }
});
app.on('window-all-closed', () => app.quit());
function shutdown() {
  if (shutdownPromise) return shutdownPromise;
  updater?.stop();
  ytdlpUpdater?.stop();
  ffmpegUpdater?.stop();
  preview.close();
  shutdownPromise = (async () => {
    for (const controller of clipRequests.values()) controller.abort();
    clipRequests.clear();
    await jobs?.shutdown(); // shutdown includes the store flush.
    await server?.close();
  })();
  return shutdownPromise;
}
app.on('before-quit', event => {
  if (quitting) return;
  event.preventDefault();
  if (shutdownPromise) return;
  shutdown().then(() => { quitting = true; app.quit(); }).catch(() => {
    shutdownPromise = undefined;
    dialog.showErrorBox('종료 오류', '작업 상태 저장 또는 로컬 서버 종료를 완료하지 못했습니다. 다시 시도하세요.');
  });
});

// ESM 진입점에서 최상위 await 로 ready 를 기다리면 ready 이벤트가 영영 오지 않으므로 then 으로 이어 붙인다.
app.whenReady().then(async () => {
  if (!app.requestSingleInstanceLock()) {
    quitting = true;
    app.quit();
    return;
  }
  try { await initialize(); }
  catch (error) {
    dialog.showErrorBox('시작 오류', error.code ? error.message : '앱을 시작하지 못했습니다. 설정과 도구 설치를 확인하세요.');
    app.quit();
  }
});
