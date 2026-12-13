/**
 * 入力シーク（#75）が出力を変えないこと。実 ffmpeg で、同じプロジェクトを「シークあり」「シークなし」で
 * デコードし、映像はフレームごとの md5、音声はストリーム全体の md5 が一致することを見る。
 *
 * 素材は 12 秒・キーフレーム 2 秒間隔。in 点が素材の途中（キーフレームの間）にあるクリップと、
 * 先頭付近（シークしない）のクリップを並べる。29.97 / 59.94 / 30 / 60fps と、fps の違う素材、
 * 音声が映像より先に始まる素材（#76）を試す。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProject } from "../../../src/core/project.ts";
import { ClipSchema, type Fps, type Project, VideoAssetSchema } from "../../../src/core/schema.ts";
import { buildGraph } from "../../../src/ffmpeg/graph/builder.ts";
import { locateBinaries } from "../../../src/ffmpeg/locate.ts";
import { probeFile } from "../../../src/ffmpeg/probe.ts";
import { runFfmpeg } from "../../../src/ffmpeg/run.ts";

const bins = locateBinaries();
const RESOLUTION = { width: 160, height: 90 };

let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "montash-input-seek-"));
}, 30_000);

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const ffmpeg = (args: string[]) => runFfmpeg(bins, ["-y", ...args], { timeoutMs: 120_000 });

/** 12 秒の素材。映像はフレームごとに絵が変わり、音声は周波数が連続的に変わる（どこを切っても区別できる） */
async function makeSource(name: string, rate: string, audioLead = 0): Promise<string> {
  const plain = join(dir, `${name}-plain.mp4`);
  await ffmpeg([
    "-f",
    "lavfi",
    "-i",
    `testsrc2=s=${RESOLUTION.width}x${RESOLUTION.height}:r=${rate}:d=12`,
    "-f",
    "lavfi",
    "-i",
    "aevalsrc='sin(2*PI*(200+40*t)*t)|sin(2*PI*(300+30*t)*t)':s=48000:d=12",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-g",
    // キーフレームは 2 秒ごと
    String(
      Math.round(
        rate
          .split("/")
          .map(Number)
          .reduce((a, b) => a / b) * 2,
      ),
    ),
    "-bf",
    "2",
    "-c:a",
    "aac",
    "-shortest",
    plain,
  ]);
  if (audioLead === 0) return plain;
  // 音声が映像より audioLead 秒先に始まる素材
  const shifted = join(dir, `${name}.mp4`);
  await ffmpeg([
    "-itsoffset",
    String(audioLead),
    "-i",
    plain,
    "-i",
    plain,
    "-map",
    "0:v",
    "-map",
    "1:a",
    "-c",
    "copy",
    shifted,
  ]);
  return shifted;
}

async function projectFor(path: string, fps: Fps): Promise<Project> {
  const { summary } = await probeFile(bins, path);
  const p = createProject({ name: "seek", fps, resolution: RESOLUTION });
  p.audio.normalize.enabled = false;
  p.assets.src = VideoAssetSchema.parse({
    id: "src",
    type: "video",
    path,
    duration_f: Math.floor((summary.duration_s ?? 0) * (fps.num / fps.den)),
    start_time_s: summary.start_time_s,
    video: summary.video,
    audio: summary.audio,
  });
  const at = (s: number) => Math.round((s * fps.num) / fps.den);
  // 7.3 秒目から 2 秒（キーフレームの間から始まる。シークする）、0.2 秒目から 1 秒（シークしない）、
  // 3.1 秒目から 1.5 秒（シークする）
  const cuts: [number, number][] = [
    [7.3, 2],
    [0.2, 1],
    [3.1, 1.5],
  ];
  let start = 0;
  cuts.forEach(([from, len], i) => {
    const in_f = at(from);
    const out_f = in_f + at(len);
    const common = { type: "media", asset: "src", start_f: start, in_f, out_f } as const;
    p.tracks[0]!.clips.push(ClipSchema.parse({ ...common, id: `v${i}`, link: `a${i}` }));
    p.tracks[1]!.clips.push(ClipSchema.parse({ ...common, id: `a${i}`, link: `v${i}`, audio: {} }));
    start += out_f - in_f;
  });
  return p;
}

/** グラフをデコードだけして、映像のフレームごとの md5 と音声全体の md5 を返す */
async function decode(
  p: Project,
  seek: boolean,
  name: string,
): Promise<{ video: string; audio: string; args: string[] }> {
  const build = (video: boolean) =>
    buildGraph(p, { resolution: RESOLUTION, source: (a) => a.path, seekInputs: seek, video, audio: !video });
  const run = async (graph: ReturnType<typeof build>, out: string[]) =>
    ffmpeg([...graph.inputs.flat(), "-filter_complex_threads", "1", "-filter_complex", graph.filterComplex, ...out]);
  // 映像と音声は別々のグラフでデコードする（1 回の実行にまとめると、NTSC の尺の端数で音声の終わりが揺れる）
  const vg = build(true);
  const ag = build(false);
  const videoOut = join(dir, `${name}-${seek}-v.txt`);
  const audioOut = join(dir, `${name}-${seek}-a.txt`);
  await run(vg, ["-map", vg.mapVideo!, "-frames:v", String(vg.totalFrames), "-f", "framemd5", videoOut]);
  await run(ag, ["-map", ag.mapAudio!, "-c:a", "pcm_s16le", "-f", "md5", audioOut]);
  // framemd5 の先頭コメント行（ffmpeg のバージョンなど）は比べない
  const video = (await readFile(videoOut, "utf8"))
    .split("\n")
    .filter((l) => l && !l.startsWith("#"))
    .join("\n");
  return { video, audio: await readFile(audioOut, "utf8"), args: [...vg.inputs.flat(), ...ag.inputs.flat()] };
}

describe("input seek gives the same frames and samples as decoding from the start (#75)", () => {
  const cases: [string, string, Fps, number][] = [
    ["30fps", "30", { num: 30, den: 1 }, 0],
    ["29.97fps", "30000/1001", { num: 30000, den: 1001 }, 0],
    ["60fps", "60", { num: 60, den: 1 }, 0],
    ["59.94fps", "60000/1001", { num: 60000, den: 1001 }, 0],
    ["60fps source in a 30fps project", "60", { num: 30, den: 1 }, 0],
    ["audio starts 0.05s before video", "30", { num: 30, den: 1 }, 0.05],
  ];
  for (const [label, rate, fps, lead] of cases) {
    test(label, async () => {
      const name = label.replace(/[^a-z0-9]+/gi, "-");
      const p = await projectFor(await makeSource(name, rate, lead), fps);
      const plain = await decode(p, false, name);
      const sought = await decode(p, true, name);
      // シークありのときは、in 点が素材の途中にある 2 クリップぶんの映像・音声入力に -ss が付く
      expect(plain.args).not.toContain("-ss");
      expect(sought.args.filter((a) => a === "-ss")).toHaveLength(4);
      expect(sought.video.split("\n")).toHaveLength(plain.video.split("\n").length);
      expect(sought.video).toBe(plain.video);
      expect(sought.audio).toBe(plain.audio);
    }, 120_000);
  }
});
