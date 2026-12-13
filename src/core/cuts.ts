/**
 * カット点の候補（`suggest cuts`、#81）。測った値（無音区間・場面転換）から候補を組み立てる純関数。
 *
 * 長尺のイベント録画では、セッションの切れ目に**長めの無音**（司会の交代・休憩）がほぼ必ずある。
 * 一方、スライド＋字幕＋手話のような合成レイアウトでは画面の変化が小さく、場面転換のスコアは
 * 境目でも低い。そこで無音を主な手がかりにし、場面転換は根拠を補うものとして扱う:
 *   - 無音区間（`minSilence` 秒以上）は 1 つずつ候補にする。前後 `window` 秒の場面転換を根拠に足す
 *   - 無音に近くない場面転換は、`sceneThreshold` 以上のものだけ単独の候補にする
 * 並べ替えや絞り込みはするが、**どれを使うかは決めない**（`suggest highlights` と同じ線引き）。
 */

export interface SilenceSpan {
  from: number;
  to: number;
  duration: number;
}

export interface SceneChange {
  /** 素材の時刻（秒） */
  time: number;
  /** ffmpeg の scene スコア（0〜1） */
  score: number;
}

export interface CutCandidate {
  /** 切る位置の目安（秒）。無音なら話し始め（無音の終わり）、場面転換だけならその時刻 */
  time_s: number;
  /** 根拠の強さ（並べ替え用。無音の長さ 30 秒で 1、場面転換のスコアを足す） */
  score: number;
  reasons: Array<"silence" | "scene">;
  /** 無音区間（話が途切れてから再開するまで） */
  silence?: SilenceSpan;
  /** 近くでいちばん大きかった場面転換 */
  scene?: SceneChange;
}

export interface CutOptions {
  /** 候補にする無音の最小の長さ（秒） */
  minSilence: number;
  /** 単独の候補にする場面転換のスコア */
  sceneThreshold: number;
  /** 無音と場面転換を同じ候補にまとめる距離（秒） */
  window: number;
}

export const CUT_DEFAULTS: CutOptions = { minSilence: 5, sceneThreshold: 0.4, window: 5 };

const round = (v: number, d = 3) => Number(v.toFixed(d));

export function suggestCuts(
  silences: readonly SilenceSpan[],
  scenes: readonly SceneChange[],
  options: Partial<CutOptions> = {},
): CutCandidate[] {
  const opts = { ...CUT_DEFAULTS, ...options };
  const used = new Set<SceneChange>();
  const out: CutCandidate[] = [];
  for (const s of silences) {
    if (s.duration < opts.minSilence) continue;
    const near = scenes.filter((c) => c.time >= s.from - opts.window && c.time <= s.to + opts.window);
    const best = near.reduce<SceneChange | undefined>((a, c) => (a && a.score >= c.score ? a : c), undefined);
    for (const c of near) used.add(c);
    out.push({
      time_s: round(s.to),
      score: round(Math.min(1, s.duration / 30) + (best?.score ?? 0)),
      reasons: best ? ["silence", "scene"] : ["silence"],
      silence: { from: round(s.from), to: round(s.to), duration: round(s.duration) },
      ...(best ? { scene: { time: round(best.time), score: round(best.score) } } : {}),
    });
  }
  for (const c of scenes) {
    if (used.has(c) || c.score < opts.sceneThreshold) continue;
    out.push({
      time_s: round(c.time),
      score: round(c.score),
      reasons: ["scene"],
      scene: { time: round(c.time), score: round(c.score) },
    });
  }
  return out.sort((a, b) => a.time_s - b.time_s);
}

/** 根拠の強い順に `count` 件へ絞り、時刻順に戻す */
export function topCuts(candidates: readonly CutCandidate[], count: number): CutCandidate[] {
  const keep = new Set([...candidates].sort((a, b) => b.score - a.score).slice(0, count));
  return candidates.filter((c) => keep.has(c));
}
