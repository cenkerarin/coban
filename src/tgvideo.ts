// Videos from the phone (src/telegram.ts): the orchestrator can't watch one but can open pictures, so a video becomes
// up to MAX_FRAMES timestamped JPEGs, picked from scene changes and a fixed interval. Sound is ignored.
// The video is untrusted input: ffprobe/ffmpeg run without a shell, with a bare environment, low priority, one thread,
// a time limit and capped output. Only the mov/mp4 demuxer is allowed (never a playlist format that names other files)
// and only the local file protocol. Their stderr is never passed on; an error here is one of a few fixed texts.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MAX_FRAMES = 12;
export const MAX_EDGE = 1280;                     // longest side of a frame, px
const MAX_PIXELS = 40_000_000;                    // a source picture larger than this is refused
const MAX_CANDIDATES = 80;                        // pictures ffmpeg may write before the pick
const SCENE = 0.08;                               // ffmpeg scene score that counts as a change (screen recordings score low)
const PROBE_TIMEOUT = 20_000;
const FRAMES_TIMEOUT = 240_000;

// ffmpeg/ffprobe: the commands (tests use fakes). timeoutMs: ffmpeg's limit (ffprobe's too, if shorter).
export type VideoTools = { ffmpeg?: string; ffprobe?: string; timeoutMs?: number };
export type Frames = { duration: number; names: string[] };
export class VideoError extends Error {}

// Runs one tool; resolves to its stdout, rejects with a VideoError.
function run(cmd: string, args: string[], o: { cwd: string; timeout: number; signal?: AbortSignal }): Promise<string> {
  const tool = path.basename(cmd);
  return new Promise((resolve, reject) => {
    const env = { PATH: [process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'].filter(Boolean).join(':'), LC_ALL: 'C' };
    const p = execFile(cmd, args, { cwd: o.cwd, env, timeout: o.timeout, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, signal: o.signal, shell: false }, (e: any, out) => {
      if (!e) return resolve(out);
      reject(new VideoError(
        e.code === 'ENOENT' ? `${tool} kurulu değil`
        : e.name === 'AbortError' ? 'durduruldu'
        : e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? `${tool} çıktısı çok uzun`
        : e.killed ? `${tool} zaman aşımı (${Math.round(o.timeout / 1000)} sn)`
        : `${tool} videoyu işleyemedi (${typeof e.code === 'number' ? `kod ${e.code}` : e.signal ?? e.code ?? '?'})`));
    });
    p.stdin?.end();
    if (p.pid) try { os.setPriority(p.pid, 10); } catch {}
  });
}

const INPUT = ['-protocol_whitelist', 'file', '-f', 'mov'];   // 'mov' is ffmpeg's one demuxer for mov, mp4, m4v, 3gp

async function probe(file: string, tools: VideoTools, cwd: string, signal?: AbortSignal): Promise<number> {
  const out = await run(tools.ffprobe ?? 'ffprobe', ['-v', 'error', ...INPUT, '-select_streams', 'V:0',
    '-show_entries', 'format=duration:stream=width,height', '-of', 'json', '-i', `file:${file}`],
  { cwd, timeout: Math.min(PROBE_TIMEOUT, tools.timeoutMs ?? PROBE_TIMEOUT), signal });
  let j: any;
  try { j = JSON.parse(out); } catch { throw new VideoError('video bilgisi okunamadı'); }
  const s = j?.streams?.[0], duration = Number(j?.format?.duration);
  if (!s) throw new VideoError('dosyada görüntü yok');
  if (!Number.isFinite(duration) || duration <= 0) throw new VideoError('video süresi okunamadı');
  if (!(Number(s.width) * Number(s.height) <= MAX_PIXELS)) throw new VideoError('görüntü boyutu çok büyük');
  return duration;
}

export type Candidate = { t: number; score: number };
// At most `max` of the candidates (in time order), as indexes: the first and the last, the strongest scene changes for
// half of the rest, then whatever is farthest in time from those already taken.
export function pickFrames(c: readonly Candidate[], max = MAX_FRAMES): number[] {
  if (c.length <= max) return c.map((_, i) => i);
  const got = new Set([0, c.length - 1]);
  const scenes = c.map((_, i) => i).filter((i) => !got.has(i) && c[i].score > SCENE).sort((a, b) => c[b].score - c[a].score);
  for (const i of scenes.slice(0, Math.floor((max - 2) / 2))) got.add(i);
  while (got.size < max) {
    let best = -1, far = -1;
    for (let i = 0; i < c.length; i++) {
      if (got.has(i)) continue;
      const d = Math.min(...[...got].map((g) => Math.abs(c[g].t - c[i].t)));
      if (d > far) { far = d; best = i; }
    }
    got.add(best);
  }
  return [...got].sort((a, b) => a - b);
}

// "frame:0 pts:0 pts_time:0" then "lavfi.scene_score=0.000000", for each picture written (metadata=print).
function parseCandidates(out: string): Candidate[] {
  const c: Candidate[] = [];
  for (const line of out.split('\n')) {
    const t = /\bpts_time:(\d+(?:\.\d+)?)/.exec(line);
    if (t) { c.push({ t: Number(t[1]), score: 0 }); continue; }
    const s = /^lavfi\.scene_score=(\d+(?:\.\d+)?)/.exec(line);
    if (s && c.length) c[c.length - 1].score = Number(s[1]);
  }
  return c;
}

// Frames of `file` into `dir` (created 700, removed again on failure), files 600, named by their second:
// kare-0012.4s.jpg. Rejects only with a VideoError.
export async function extractFrames(file: string, dir: string, tools: VideoTools = {}, signal?: AbortSignal): Promise<Frames> {
  let made = false;
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
    made = true;
    fs.chmodSync(dir, 0o700);
    const duration = await probe(file, tools, dir, signal);
    // A candidate: the first picture, one `step` after the previous one, or a scene change at least `gap` after it.
    const step = Math.max(1, duration / (MAX_FRAMES - 1)).toFixed(3), gap = Math.max(0.4, duration / 60).toFixed(3);
    const select = `isnan(prev_selected_t)+gte(t-prev_selected_t,${step})+gt(scene,${SCENE})*gte(t-prev_selected_t,${gap})`;
    const scale = `w='min(${MAX_EDGE},iw)':h='min(${MAX_EDGE},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`;
    const out = await run(tools.ffmpeg ?? 'ffmpeg', ['-nostdin', '-hide_banner', '-v', 'error', '-threads', '1',
      '-max_pixels', String(MAX_PIXELS), ...INPUT, '-i', `file:${file}`, '-map', '0:V:0', '-an', '-sn', '-dn',
      '-vf', `select='${select}',metadata=print:file=-,scale=${scale}`, '-fps_mode', 'passthrough',
      '-frames:v', String(MAX_CANDIDATES), '-threads', '1', '-q:v', '3', '-f', 'image2', 'aday-%03d.jpg'],
    { cwd: dir, timeout: tools.timeoutMs ?? FRAMES_TIMEOUT, signal });
    const files = fs.readdirSync(dir).filter((f) => /^aday-\d+\.jpg$/.test(f)).sort();
    const cand = parseCandidates(out).slice(0, files.length);
    if (!cand.length) throw new VideoError('videodan kare çıkmadı');
    const names: string[] = [];
    for (const i of pickFrames(cand)) {
      const name = `kare-${cand[i].t.toFixed(1).padStart(6, '0')}s.jpg`;
      if (names.includes(name)) continue;
      fs.renameSync(path.join(dir, files[i]), path.join(dir, name));
      fs.chmodSync(path.join(dir, name), 0o600);
      names.push(name);
    }
    for (const f of files) fs.rmSync(path.join(dir, f), { force: true });
    return { duration, names };
  } catch (e: any) {
    if (made) try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    throw e instanceof VideoError ? e : new VideoError(`kareler yazılamadı (${e?.code ?? 'hata'})`);
  }
}

// 0:07 · 12:34 · 1:02:03
export function durationText(sec: number): string {
  const s = Math.max(0, Math.round(sec)), p = (n: number) => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
  return h ? `${h}:${p(m)}:${p(s % 60)}` : `${m}:${p(s % 60)}`;
}
