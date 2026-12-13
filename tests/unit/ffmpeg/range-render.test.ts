/**
 * 区間レンダー（#77）が、全尺レンダーの同じ区間と同じ映像・音声になること。実 ffmpeg でデコードして比べる。
 *
 * 40 秒の素材を V1/A1 に 1 本（A1 にトラックフェードアウト）、A2 にフェード・ゲイン付きの BGM を 2 本置く。
 * 区間レンダーは区間の 10 秒手前から音声を組み立て、窓より前のクリップは作らず、
 * 窓にかかるクリップは窓の原点から読む（その前をデコードしない）。それでも出力は全尺の切り出しと
 * サンプル単位で一致する（映像はフレームごとの md5、音声は float のサンプル列）。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProject } from "../../../src/core/project.ts";
import { AudioAssetSchema, ClipSchema, type Project, TrackSchema, VideoAssetSchema } from "../../../src/core/schema.ts";
import { buildGraph } from "../../../src/ffmpeg/graph/builder.ts";
import type { GraphRange } from "../../../src/ffmpeg/graph/types.ts";
import { locateBinaries } from "../../../src/ffmpeg/locate.ts";
import { probeFile } from "../../../src/ffmpeg/probe.ts";
import { runFfmpeg } from "../../../src/ffmpeg/run.ts";

const bins = locateBinaries();
const RESOLUTION = { width: 96, height: 54 };
const FPS = { num: 30, den: 1 };
const SR = 48000;
const ffmpeg = (args: string[]) => runFfmpeg(bins, ["-y", ...args], { timeoutMs: 120_000 });

let dir: string;
let project: Project;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "montash-range-render-"));
  const src = join(dir, "src.mp4");
  const bgm = join(dir, "bgm.m4a");
  await ffmpeg([
    "-f",
    "lavfi",
    "-i",
    `testsrc2=s=${RESOLUTION.width}x${RESOLUTION.height}:r=30:d=40`,
    "-f",
    "lavfi",
    "-i",
    "aevalsrc='sin(2*PI*(200+10*t)*t)|sin(2*PI*(300+7*t)*t)':s=48000:d=40",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-g",
    "60",
    "-c:a",
    "aac",
    "-shortest",
    src,
  ]);
  await ffmpeg(["-f", "lavfi", "-i", "aevalsrc='0.3*sin(2*PI*(500+5*t)*t)':s=48000:d=30", "-c:a", "aac", bgm]);
  const [s, b] = await Promise.all([probeFile(bins, src), probeFile(bins, bgm)]);

  const p = createProject({ name: "range", fps: FPS, resolution: RESOLUTION });
  p.audio.normalize.enabled = false;
  p.assets.src = VideoAssetSchema.parse({
    id: "src",
    type: "video",
    path: src,
    duration_f: 1200,
    start_time_s: s.summary.start_time_s,
    video: s.summary.video,
    audio: s.summary.audio,
  });
  p.assets.bgm = AudioAssetSchema.parse({
    id: "bgm",
    type: "audio",
    path: bgm,
    duration_f: 900,
    start_time_s: b.summary.start_time_s,
    audio: b.summary.audio,
  });
  p.tracks.push(TrackSchema.parse({ id: "A2", kind: "audio" }));
  const clip = (extra: Record<string, unknown>) => ClipSchema.parse({ type: "media", ...extra });
  p.tracks[0]!.clips.push(clip({ id: "v", asset: "src", start_f: 0, in_f: 0, out_f: 1200, link: "a" }));
  p.tracks[1]!.clips.push(clip({ id: "a", asset: "src", start_f: 0, in_f: 0, out_f: 1200, link: "v", audio: {} }));
  // A1 の最後 2 秒にトラックフェードアウト
  p.tracks[1]!.fade = { ...p.tracks[1]!.fade, out_f: 60 };
  // A2: 5〜20 秒（フェードイン 1 秒・アウト 2 秒、-6dB）と 24〜36 秒（in 3 秒から、フェードイン 3 秒）
  p.tracks[2]!.clips.push(
    clip({
      id: "b1",
      asset: "bgm",
      start_f: 150,
      in_f: 0,
      out_f: 450,
      audio: { gain_db: -6, fade: { in_f: 30, out_f: 60, curve: "tri" } },
    }),
    clip({ id: "b2", asset: "bgm", start_f: 720, in_f: 90, out_f: 450, audio: { fade: { in_f: 90, out_f: 0 } } }),
  );
  project = p;
}, 120_000);

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** グラフをデコードして、映像のフレームごとの md5 と音声の float サンプル列を返す */
async function decode(range: GraphRange | undefined, name: string) {
  const build = (video: boolean) =>
    buildGraph(project, {
      resolution: RESOLUTION,
      source: (a) => a.path,
      seekInputs: true,
      video,
      audio: !video,
      ...(range ? { range } : {}),
    });
  const run = (g: ReturnType<typeof build>, out: string[]) =>
    ffmpeg([...g.inputs.flat(), "-filter_complex_threads", "1", "-filter_complex", g.filterComplex, ...out]);
  const vg = build(true);
  const ag = build(false);
  const vOut = join(dir, `${name}-v.txt`);
  const aOut = join(dir, `${name}-a.f32`);
  await run(vg, ["-map", vg.mapVideo!, "-frames:v", String(vg.totalFrames), "-f", "framemd5", vOut]);
  await run(ag, ["-map", ag.mapAudio!, "-c:a", "pcm_f32le", "-f", "f32le", aOut]);
  const frames = (await readFile(vOut, "utf8"))
    .split("\n")
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => l.split(",").at(-1)!.trim());
  const buf = await readFile(aOut);
  return {
    frames,
    audio: new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4),
    inputs: ag.inputs,
  };
}

describe("a range render equals the same range of the full render (#77)", () => {
  let full: Awaited<ReturnType<typeof decode>>;
  beforeAll(async () => {
    full = await decode(undefined, "full");
    expect(full.frames).toHaveLength(1200);
  }, 120_000);

  const cases: [string, GraphRange][] = [
    // 窓の原点（15 秒）は A1 の途中・b1 の途中。b1 はフェードアウトにかからないので原点から読む
    ["25s..32s (inside clips, around b2's fade-in)", { from_f: 750, to_f: 960 }],
    // 窓の原点は 0（区間が先頭から 10 秒以内）
    ["2s..6s (window starts at 0)", { from_f: 60, to_f: 180 }],
    // 末尾まで。A1 のトラックフェードアウトを含む
    ["30s..40s (track fade-out at the end)", { from_f: 900, to_f: 1200 }],
    // 1 フレームだけ
    ["one frame at 33.3s", { from_f: 1000, to_f: 1001 }],
  ];
  for (const [label, range] of cases) {
    test(label, async () => {
      const part = await decode(range, label.replace(/[^a-z0-9]+/gi, "-"));
      expect(part.frames).toEqual(full.frames.slice(range.from_f, range.to_f));
      const from = (range.from_f * SR) / 30;
      const to = (range.to_f * SR) / 30;
      const channels = 2;
      const expected = full.audio.subarray(from * channels, to * channels);
      expect(part.audio.length).toBe(expected.length);
      let maxDiff = 0;
      for (let i = 0; i < expected.length; i++) maxDiff = Math.max(maxDiff, Math.abs(part.audio[i]! - expected[i]!));
      expect(maxDiff).toBe(0);
    }, 120_000);
  }

  test("clips that end before the window are not opened, and A1 is read from the window origin", async () => {
    // 25s..32s: 窓は 15s〜32s。b1（5〜20 秒）は窓にかかる、b2 もかかる → 入力は a / b1 / b2 の 3 本
    const g = buildGraph(project, {
      resolution: RESOLUTION,
      source: (a) => a.path,
      seekInputs: true,
      video: false,
      range: { from_f: 750, to_f: 960 },
    });
    expect(g.inputs).toHaveLength(3);
    // A1 は窓の原点（15 秒）の 1 秒手前へシークする
    expect(g.inputs[0]).toEqual(["-ss", "14", "-i", project.assets.src!.path]);
    // 35s..40s: b1 は窓（25〜40 秒）より前で終わるので開かない
    const late = buildGraph(project, {
      resolution: RESOLUTION,
      source: (a) => a.path,
      video: false,
      range: { from_f: 1050, to_f: 1200 },
    });
    expect(late.inputs).toHaveLength(2);
  });
});
