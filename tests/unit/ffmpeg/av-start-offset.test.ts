/**
 * 映像と音声の start_time がずれた素材の A/V 同期（#76）。実 ffmpeg でレンダーして確かめる。
 *
 * 映像の 1.0 秒目（映像の先頭フレームから数えた時刻）に白フラッシュ、同じ表示時刻に 1kHz のビープを入れた素材を、
 * 「音声が 0.1 秒先に始まる」「音声が 0.1 秒後に始まる」の 2 通りで作る。どちらもレンダー後に
 * フラッシュとビープの立ち上がりが 1 フレーム以内で一致することを見る。
 * 補正が無いと、ストリームごとに 0 合わせされて 0.1 秒（3 フレーム）ずれる。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProject } from "../../../src/core/project.ts";
import { ClipSchema, type Project, VideoAssetSchema } from "../../../src/core/schema.ts";
import { streamOffsetSamples } from "../../../src/ffmpeg/graph/builder.ts";
import { locateBinaries } from "../../../src/ffmpeg/locate.ts";
import { probeFile } from "../../../src/ffmpeg/probe.ts";
import { buildRenderPlan } from "../../../src/ffmpeg/render.ts";
import { runFfmpeg } from "../../../src/ffmpeg/run.ts";

const bins = locateBinaries();
const RESOLUTION = { width: 160, height: 90 };
const FPS = 30;
/** 映像の先頭フレームから数えたフラッシュの時刻（秒） */
const FLASH_S = 1;
/** ストリーム間の開始時刻差（秒） */
const SHIFT_S = 0.1;
/** 1 フレーム */
const TOLERANCE_S = 1 / FPS;

let dir: string;

async function ffmpeg(args: string[]): Promise<string[]> {
  const lines: string[] = [];
  await runFfmpeg(bins, ["-y", ...args], { onStderrLine: (l) => lines.push(l), timeoutMs: 120_000 });
  return lines;
}

/**
 * 映像（3 秒、FLASH_S から 0.1 秒白）と音声（表示時刻で映像のフラッシュと同時にビープ）を、
 * `audioLead` 秒だけ音声が先に始まるように mux する（負なら音声が後に始まる）。
 */
async function makeSource(name: string, audioLead: number): Promise<string> {
  const video = join(dir, `${name}-v.mp4`);
  const audio = join(dir, `${name}-a.wav`);
  const out = join(dir, `${name}.mov`);
  await ffmpeg([
    "-f",
    "lavfi",
    "-i",
    `color=c=black:s=${RESOLUTION.width}x${RESOLUTION.height}:r=${FPS}:d=3,drawbox=enable='between(t,${FLASH_S},${FLASH_S + 0.1})':x=0:y=0:w=iw:h=ih:color=white:t=fill`,
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-g",
    "1",
    video,
  ]);
  // 音声のローカル時刻で、映像のフラッシュと同じ表示時刻になる位置にビープを置く
  const beep = FLASH_S + audioLead;
  await ffmpeg([
    "-f",
    "lavfi",
    "-i",
    `sine=f=1000:r=48000:d=3.5,volume='if(between(t,${beep},${beep + 0.3}),1,0)':eval=frame`,
    "-c:a",
    "pcm_s16le",
    audio,
  ]);
  // -itsoffset で後に始まる側をずらす（PCM なので AAC の priming に左右されない）
  const videoLater = audioLead >= 0;
  await ffmpeg([
    ...(videoLater ? ["-itsoffset", String(audioLead)] : []),
    "-i",
    video,
    ...(videoLater ? [] : ["-itsoffset", String(-audioLead)]),
    "-i",
    audio,
    "-map",
    "0:v",
    "-map",
    "1:a",
    "-c:v",
    "copy",
    "-c:a",
    "pcm_s16le",
    out,
  ]);
  return out;
}

async function projectFor(path: string): Promise<Project> {
  const { summary } = await probeFile(bins, path);
  const p = createProject({ name: "av", fps: { num: FPS, den: 1 }, resolution: RESOLUTION });
  p.audio.normalize.enabled = false;
  p.assets.src = VideoAssetSchema.parse({
    id: "src",
    type: "video",
    path,
    duration_f: 2 * FPS,
    video: summary.video,
    audio: summary.audio,
  });
  p.tracks[0]!.clips.push(
    ClipSchema.parse({ id: "c1", type: "media", asset: "src", start_f: 0, in_f: 0, out_f: 2 * FPS, link: "c2" }),
  );
  p.tracks[1]!.clips.push(
    ClipSchema.parse({
      id: "c2",
      type: "media",
      asset: "src",
      start_f: 0,
      in_f: 0,
      out_f: 2 * FPS,
      link: "c1",
      audio: {},
    }),
  );
  return p;
}

async function render(p: Project, name: string): Promise<string> {
  const output = join(dir, name);
  const plan = await buildRenderPlan(p, dir, output, {
    preset: "web-preview",
    resolution: RESOLUTION,
    crf: 40,
    speed: "ultrafast",
    threads: 2,
  });
  await runFfmpeg(bins, ["-y", ...plan.args], { timeoutMs: 120_000 });
  return output;
}

/** 最初に白くなったフレームの時刻（秒） */
async function flashAt(path: string): Promise<number> {
  const lines = await ffmpeg([
    "-i",
    path,
    "-an",
    "-vf",
    "signalstats,metadata=mode=print:key=lavfi.signalstats.YAVG",
    "-f",
    "null",
    "-",
  ]);
  let pts: number | undefined;
  for (const line of lines) {
    const frame = /pts_time:([\d.]+)/.exec(line);
    if (frame) pts = Number(frame[1]);
    const y = /lavfi\.signalstats\.YAVG=([\d.]+)/.exec(line);
    if (y && Number(y[1]) > 128 && pts !== undefined) return pts;
  }
  throw new Error(`no flash found in ${path}`);
}

/** ビープの立ち上がり（最初の無音区間が終わる時刻、秒） */
async function beepAt(path: string): Promise<number> {
  const lines = await ffmpeg(["-i", path, "-vn", "-af", "silencedetect=noise=-30dB:d=0.05", "-f", "null", "-"]);
  for (const line of lines) {
    const m = /silence_end:\s*([\d.]+)/.exec(line);
    if (m) return Number(m[1]);
  }
  throw new Error(`no beep found in ${path}`);
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "montash-av-offset-"));
}, 30_000);

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("streams that start at different times stay in sync (#76)", () => {
  for (const [label, lead] of [
    ["audio starts first", SHIFT_S],
    ["audio starts later", -SHIFT_S],
  ] as const) {
    test(label, async () => {
      const source = await makeSource(label.replaceAll(" ", "-"), lead);
      const p = await projectFor(source);
      // 素材そのものが、ストリームの開始時刻のずれを持っていること（テストの前提）
      expect(streamOffsetSamples(p.assets.src!, 48000)).toBe(Math.round(lead * 48000));

      const output = await render(p, `${label.replaceAll(" ", "-")}-out.mp4`);
      const flash = await flashAt(output);
      const beep = await beepAt(output);
      expect(Math.abs(flash - FLASH_S)).toBeLessThanOrEqual(TOLERANCE_S);
      expect(Math.abs(beep - flash)).toBeLessThanOrEqual(TOLERANCE_S);
    }, 120_000);
  }

  test("assets without per-stream start times are left as they are", () => {
    const asset = VideoAssetSchema.parse({ id: "old", type: "video", path: "old.mp4", duration_f: 30 });
    expect(streamOffsetSamples(asset, 48000)).toBe(0);
  });
});
