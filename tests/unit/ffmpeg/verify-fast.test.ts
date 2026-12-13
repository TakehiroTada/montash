/**
 * `render verify` の速いモード（#80）。パケット数で数えても、全フレームをデコードして数えたときと
 * 同じフレーム数になり、数が合わなければ同じように E_RENDER_VERIFY になる。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MontashError } from "../../../src/cli/errors.ts";
import { createProject } from "../../../src/core/project.ts";
import { ClipSchema, type Project, VideoAssetSchema } from "../../../src/core/schema.ts";
import { locateBinaries } from "../../../src/ffmpeg/locate.ts";
import { probeFile } from "../../../src/ffmpeg/probe.ts";
import { buildRenderPlan, verifyRender } from "../../../src/ffmpeg/render.ts";
import { runFfmpeg } from "../../../src/ffmpeg/run.ts";

const bins = locateBinaries();
const RESOLUTION = { width: 160, height: 90 };
let dir: string;
let project: Project;
let output: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "montash-verify-fast-"));
  const src = join(dir, "src.mp4");
  await runFfmpeg(
    bins,
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=160x90:r=30000/1001:d=4",
      "-f",
      "lavfi",
      "-i",
      "sine=f=440:r=48000:d=4",
      "-c:v",
      "libx264",
      "-c:a",
      "aac",
      "-shortest",
      src,
    ],
    { timeoutMs: 60_000 },
  );
  const { summary } = await probeFile(bins, src);
  project = createProject({ name: "verify", fps: { num: 30000, den: 1001 }, resolution: RESOLUTION });
  project.audio.normalize.enabled = false;
  project.assets.src = VideoAssetSchema.parse({
    id: "src",
    type: "video",
    path: src,
    duration_f: 119,
    video: summary.video,
    audio: summary.audio,
  });
  project.tracks[0]!.clips.push(
    ClipSchema.parse({ id: "v", type: "media", asset: "src", start_f: 0, in_f: 7, out_f: 107, link: "a" }),
  );
  project.tracks[1]!.clips.push(
    ClipSchema.parse({ id: "a", type: "media", asset: "src", start_f: 0, in_f: 7, out_f: 107, link: "v", audio: {} }),
  );
  output = join(dir, "out.mp4");
  const plan = await buildRenderPlan(project, dir, output, {
    preset: "web-preview",
    resolution: RESOLUTION,
    crf: 40,
    speed: "ultrafast",
  });
  await runFfmpeg(bins, ["-y", ...plan.args], { timeoutMs: 120_000 });
}, 120_000);

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("fast (packet count) and full (decoded frames) agree on a render", async () => {
  const full = await verifyRender(bins, output, project, RESOLUTION, undefined, "full");
  const fast = await verifyRender(bins, output, project, RESOLUTION, undefined, "fast");
  expect(full.valid).toBe(true);
  expect(fast.valid).toBe(true);
  expect(fast.actual_frames).toBe(100);
  expect(fast.actual_frames).toBe(full.actual_frames);
  expect(fast.expected_frames).toBe(full.expected_frames);
  expect(fast.method).toBe("fast");
  expect(full.method).toBe("full");
});

test("fast mode still reports a frame-count mismatch", async () => {
  try {
    await verifyRender(bins, output, project, RESOLUTION, 101, "fast");
    throw new Error("expected E_RENDER_VERIFY");
  } catch (e) {
    expect(e).toBeInstanceOf(MontashError);
    expect((e as MontashError).code).toBe("E_RENDER_VERIFY");
    expect((e as MontashError).message).toContain("video frame count 100 != 101");
  }
});
