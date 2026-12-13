/**
 * コンタクトシート（#81）。素材から一定間隔でコマを抜き、`tile` で 1 枚の一覧画像にする。
 *
 * 長尺の録画からカット点を探すとき、AI も人も「全体を一覧してから、怪しいところを細かく見る」。
 * その一覧を montash から出す。各コマの時刻とタイル内の位置（行・列）は JSON でも返すので、
 * 画像を読む側が「何枚目が何秒か」を数え間違えない。
 *
 * - コマは `-ss <t> -i <src> -frames:v 1` で 1 枚ずつ抜く（入力シークなので、4 時間の素材でも
 *   コマ数に比例した時間で終わる）。並列数は `concurrency`。
 * - 時刻の焼き込みは `drawtext`（ffmpeg が持っていれば）。無ければ焼かずに JSON だけで返す。
 * - 時刻は素材の時間軸（映像の先頭フレームが 0。in_f / out_f と同じ）。
 */
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Binaries } from "./locate.ts";
import { runFfmpeg } from "./run.ts";

export interface SheetTile {
  /** 0 始まりの通し番号（左上から右へ、行の折り返しで下へ） */
  index: number;
  /** 0 始まりの行 */
  row: number;
  /** 0 始まりの列 */
  col: number;
  /** 素材の時刻（秒） */
  time_s: number;
  /** `H:MM:SS`（焼き込む文字列と同じ） */
  label: string;
}

/** `[from, to)` を `every` 秒ごとに刻む。`to` ちょうどは含めない */
export function sheetTimes(from: number, to: number, every: number): number[] {
  if (!(every > 0)) throw new RangeError("every must be positive");
  const out: number[] = [];
  // 浮動小数の積み上げ誤差を避けるため、k * every で数える
  for (let k = 0; ; k++) {
    const t = from + k * every;
    if (t >= to - 1e-9) break;
    out.push(Number(t.toFixed(6)));
  }
  return out;
}

/** 秒 → `H:MM:SS`（1 時間未満も時を出す。長尺で桁が揃う）。`decimals` 桁まで秒の小数を付ける */
export function sheetLabel(seconds: number, decimals = 0): string {
  const scale = 10 ** decimals;
  const total = Math.floor(seconds * scale + 1e-6);
  const s = Math.floor(total / scale);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const frac = decimals > 0 ? `.${String(total % scale).padStart(decimals, "0")}` : "";
  return `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}${frac}`;
}

/** ラベルに要る秒の小数桁（時刻がすべて整数秒なら 0、そうでなければ 1〜3） */
export function labelDecimals(times: readonly number[]): number {
  for (let d = 0; d < 3; d++) if (times.every((t) => Math.abs(t * 10 ** d - Math.round(t * 10 ** d)) < 1e-6)) return d;
  return 3;
}

/** タイルの並び（行・列）を付ける */
export function layoutTiles(times: readonly number[], cols: number): SheetTile[] {
  const decimals = labelDecimals(times);
  return times.map((time_s, index) => ({
    index,
    row: Math.floor(index / cols),
    col: index % cols,
    time_s,
    label: sheetLabel(time_s, decimals),
  }));
}

export interface SheetOptions {
  /** 読むファイル */
  path: string;
  /** 素材の時刻 → ファイルのシーク位置（秒）へ足す量（元の素材なら映像の start - コンテナの start） */
  seekOffsetS: number;
  times: readonly number[];
  cols: number;
  /** 1 コマの幅（px）。高さは縦横比を保つ偶数 */
  width: number;
  /** 時刻を焼き込む（drawtext が使えるときだけ） */
  label: boolean;
  output: string;
  concurrency?: number;
  signal?: AbortSignal;
}

function drawtextLabel(text: string, width: number): string {
  const size = Math.max(12, Math.round(width / 14));
  // 値の中の ':' はオプション区切りなので \: にする（全体を '...' で囲む）
  return `drawtext=text='${text.replaceAll(":", "\\:")}':x=6:y=6:fontsize=${size}:fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=4`;
}

/**
 * コマを抜いて 1 枚にタイルする。`labeled` は実際に時刻を焼き込めたか
 * （drawtext がフォントを見つけられない環境では、焼かずに作り直す）。
 */
export async function buildSheet(
  bins: Binaries,
  opts: SheetOptions,
): Promise<{ tiles: SheetTile[]; rows: number; labeled: boolean }> {
  if (opts.times.length === 0) throw new RangeError("no frames to put on the sheet");
  const tiles = layoutTiles(opts.times, opts.cols);
  const rows = Math.ceil(tiles.length / opts.cols);
  const work = await mkdtemp(join(tmpdir(), "montash-sheet-"));
  try {
    const frame = (i: number) => join(work, `${String(i).padStart(6, "0")}.jpg`);
    const grab = async (tile: SheetTile, label: boolean) => {
      const filters = [`scale=${opts.width}:-2`, ...(label ? [drawtextLabel(tile.label, opts.width)] : [])];
      await runFfmpeg(
        bins,
        [
          "-y",
          "-ss",
          String(Number((tile.time_s + opts.seekOffsetS).toFixed(6))),
          "-i",
          opts.path,
          "-an",
          "-frames:v",
          "1",
          "-vf",
          filters.join(","),
          "-q:v",
          "3",
          frame(tile.index),
        ],
        { timeoutMs: 120_000, ...(opts.signal ? { signal: opts.signal } : {}) },
      );
      // 末尾ぎりぎりのシークでは 1 枚も出ないことがある
      if (!(await stat(frame(tile.index)).catch(() => null)))
        throw new Error(`no frame at ${tile.label} (${tile.time_s}s)`);
    };

    // 時刻の焼き込みは 1 枚目で試し、失敗したら焼かずに進める（drawtext のフォント解決は環境次第）
    let labeled = opts.label;
    if (labeled) {
      try {
        await grab(tiles[0]!, true);
      } catch {
        labeled = false;
      }
    }
    const queue = tiles.slice(labeled ? 1 : 0);
    const worker = async () => {
      for (;;) {
        const tile = queue.shift();
        if (!tile) return;
        await grab(tile, labeled);
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.concurrency ?? 4, queue.length)) }, worker));

    await runFfmpeg(
      bins,
      [
        "-y",
        "-framerate",
        "1",
        "-i",
        join(work, "%06d.jpg"),
        "-vf",
        `tile=${opts.cols}x${rows}:padding=4:margin=4:color=black`,
        "-frames:v",
        "1",
        "-q:v",
        "3",
        opts.output,
      ],
      { timeoutMs: 300_000, ...(opts.signal ? { signal: opts.signal } : {}) },
    );
    return { tiles, rows, labeled };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
