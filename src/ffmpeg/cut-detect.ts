/**
 * カット点の手がかりを測る（#81、`suggest cuts`）。無音区間（silencedetect）と場面転換（scene スコア）。
 *
 * - 無音は音声だけをデコードする（4.5 時間の録画で 30 秒前後）。
 * - 場面転換は**キーフレームだけ**をデコードして比べる（`-skip_frame nokey`）。精度はキーフレーム間隔
 *   （OBS の録画で 2 秒前後）だが、全フレームを見るより一桁速い。細かい位置は `assets sheet` で詰める。
 * - 時刻は素材の時間軸（映像の先頭が 0）。`seekOffsetS` は元の素材のコンタクトシートと同じ補正。
 */
import type { SceneChange, SilenceSpan } from "../core/cuts.ts";
import type { Binaries } from "./locate.ts";
import { runFfmpeg } from "./run.ts";

export interface DetectRange {
  path: string;
  /** 素材の時刻 → ファイルのシーク位置へ足す量（秒） */
  seekOffsetS: number;
  from: number;
  to: number;
  signal?: AbortSignal;
}

function rangeArgs(r: DetectRange): string[] {
  return ["-ss", String(Number((r.from + r.seekOffsetS).toFixed(6))), "-t", String(Number((r.to - r.from).toFixed(6)))];
}

const signalOpt = (r: DetectRange) => (r.signal ? { signal: r.signal } : {});

/** silencedetect の出力（`silence_start: x` / `silence_end: y | silence_duration: d`）を読む */
export function parseSilences(lines: readonly string[], offset: number, end: number): SilenceSpan[] {
  const out: SilenceSpan[] = [];
  let start: number | undefined;
  for (const line of lines) {
    const s = /silence_start:\s*(-?[\d.]+)/.exec(line);
    if (s) start = Number(s[1]);
    const e = /silence_end:\s*([\d.]+)\s*\|\s*silence_duration:\s*([\d.]+)/.exec(line);
    if (e) {
      const to = Number(e[1]);
      const duration = Number(e[2]);
      const from = start ?? to - duration;
      out.push({ from: Math.max(0, from) + offset, to: to + offset, duration });
      start = undefined;
    }
  }
  // 末尾まで無音のまま終わった区間
  if (start !== undefined && end - (start + offset) > 0)
    out.push({ from: start + offset, to: end, duration: end - (start + offset) });
  return out;
}

/** metadata=print の出力（`pts_time:x` の行の後に `lavfi.scene_score=y`）を読む */
export function parseScenes(lines: readonly string[], offset: number): SceneChange[] {
  const out: SceneChange[] = [];
  let pts: number | undefined;
  for (const line of lines) {
    const p = /pts_time:\s*(-?[\d.]+)/.exec(line);
    if (p) pts = Number(p[1]);
    const s = /lavfi\.scene_score=([\d.]+)/.exec(line);
    if (s && pts !== undefined) {
      out.push({ time: Math.max(0, pts) + offset, score: Number(s[1]) });
      pts = undefined;
    }
  }
  return out;
}

export async function detectSilences(
  bins: Binaries,
  r: DetectRange,
  opts: { noiseDb: number; minSilence: number },
): Promise<SilenceSpan[]> {
  const lines: string[] = [];
  await runFfmpeg(
    bins,
    [
      ...rangeArgs(r),
      "-i",
      r.path,
      "-vn",
      "-af",
      `silencedetect=noise=${opts.noiseDb}dB:d=${opts.minSilence}`,
      "-f",
      "null",
      "-",
    ],
    { onStderrLine: (l) => lines.push(l), timeoutMs: 3_600_000, ...signalOpt(r) },
  );
  return parseSilences(lines, r.from, r.to);
}

export async function detectScenes(bins: Binaries, r: DetectRange, opts: { minScore: number }): Promise<SceneChange[]> {
  const lines: string[] = [];
  await runFfmpeg(
    bins,
    [
      "-skip_frame",
      "nokey",
      ...rangeArgs(r),
      "-i",
      r.path,
      "-an",
      "-vf",
      `scale=160:-2,select='gt(scene\\,${opts.minScore})',metadata=print`,
      "-f",
      "null",
      "-",
    ],
    { onStderrLine: (l) => lines.push(l), timeoutMs: 3_600_000, ...signalOpt(r) },
  );
  return parseScenes(lines, r.from);
}
