/**
 * 入力シーク（#75）。クリップの in 点のすこし手前まで `-ss` で飛ばし、in 点より前をデコードしないようにする。
 *
 * `-ss` を付けた入力のタイムスタンプは「コンテナの start_time + シーク位置」が 0 になる（ffmpeg の既定）。
 * グラフ側はそれを元の時間軸（映像 / 音声ストリームの先頭が 0）へ戻してから、これまでと同じ位置で切り出すので、
 * シークしないときとフレーム・サンプル単位で同じ結果になる。
 *
 * ストリームごとの start_time（`asset.video.start_s` / `asset.audio.start_s`）とコンテナの start_time
 * （`asset.start_time_s`）が分かっている素材だけをシークする（それ以前に import した素材はこれまでどおり先頭から読む）。
 * シーク位置は in 点の `SEEK_MARGIN_S` 秒手前に取る。デコーダのプリロールや fps 変換の丸めを余白で吸収するため。
 */
import type { Asset } from "../../core/schema.ts";
import type { GraphContext } from "./types.ts";

/** in 点の何秒手前にシークするか */
export const SEEK_MARGIN_S = 1;

/** `-ss` に渡す秒（マイクロ秒まで。末尾の 0 は落とす） */
function seconds(s: number): string {
  return Number(s.toFixed(6)).toString();
}

function starts(asset: Asset, stream: "video" | "audio"): { stream: number; container: number } | undefined {
  if (asset.type !== "video" && asset.type !== "audio") return undefined;
  const info = stream === "video" ? (asset as { video?: { start_s?: number } }).video : asset.audio;
  const s = info?.start_s;
  const c = asset.start_time_s;
  if (typeof s !== "number" || typeof c !== "number") return undefined;
  return { stream: s, container: c };
}

/**
 * 映像クリップの入力シーク。`fromFrame` はシーク後の最初のフレームが元の時間軸で何フレーム目か
 * （グラフは `setpts=PTS+fromFrame/fps/TB` で時間軸を戻す）。シークしないときは undefined。
 */
export function videoInputSeek(
  ctx: GraphContext,
  asset: Asset,
  srcIn: number,
): { args: string[]; fromFrame: number } | undefined {
  if (!ctx.opts.seekInputs || asset.type !== "video") return undefined;
  const at = starts(asset, "video");
  if (!at) return undefined;
  const margin = Math.ceil((ctx.fps.num / ctx.fps.den) * SEEK_MARGIN_S);
  const fromFrame = srcIn - margin;
  if (fromFrame <= 0) return undefined;
  const t = (fromFrame * ctx.fps.den) / ctx.fps.num;
  return { args: ["-ss", seconds(t + at.stream - at.container)], fromFrame };
}

/**
 * 音声クリップの入力シーク。`fromSample` はシーク後の最初のサンプルが元の音声ストリームで何サンプル目か
 * （グラフは切り出し開始を `startSample - fromSample` にずらす）。シークしないときは undefined。
 */
export function audioInputSeek(
  ctx: GraphContext,
  asset: Asset,
  startSample: number,
): { args: string[]; fromSample: number } | undefined {
  if (!ctx.opts.seekInputs) return undefined;
  const at = starts(asset, "audio");
  if (!at) return undefined;
  const fromSample = startSample - Math.ceil(ctx.sampleRate * SEEK_MARGIN_S);
  if (fromSample <= 0) return undefined;
  return { args: ["-ss", seconds(fromSample / ctx.sampleRate + at.stream - at.container)], fromSample };
}
