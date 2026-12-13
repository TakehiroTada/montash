/**
 * フィルタグラフの組み立て（docs/07 §3〜§9）。
 *
 *   クリップ正規化（§3）→ トラック内連結 concat / xfade（§4）→ トラック間 overlay（§5）
 *   音声はクリップ正規化（§8.1）→ acrossfade（§8.2）→ adelay → トラック amix → master（§8.3）
 *
 * `render` と `preview build` が共通で使う。`opts.range` を渡すとその区間だけのグラフになり（音声は §8.5）、
 * 出力の先頭が 0 フレームになる（プレビューのセグメント。§11.1）。
 */
import { MontashError } from "../../cli/errors.ts";
import { timelineDurationF } from "../../core/assets.ts";
import {
  type Asset,
  type Clip,
  clipDurationF,
  clipEndF,
  type Ducking,
  isGeneratorClip,
  isMediaClip,
  isOpaqueClip,
  isSubtitleClip,
  isTextClip,
  type Project,
  type Track,
  type Transition,
} from "../../core/schema.ts";
import { assertGeneratorAvailable } from "../../registry/generators.ts";
import {
  type AudioStream,
  delayAudio,
  fitAudio,
  foldAcrossfade,
  loudnormFilters,
  mixAudio,
  normalizeAudioClip,
  sidechainDuck,
  simpleDuck,
  splitAudio,
} from "./audio.ts";
import { overlayPosition, overlayStream, type Transform } from "./overlay.ts";
import { audioInputSeek } from "./seek.ts";
import { textFilters } from "./text.ts";
import {
  type ClipGroup,
  clipHandles,
  foldXfade,
  groupByTransitions,
  indexTransitions,
  type TransitionIndex,
} from "./transitions.ts";
import {
  type FilterGraph,
  GraphContext,
  type GraphOptions,
  type GraphRange,
  pluginMissing,
  type Stream,
  unsupported,
} from "./types.ts";
import { blankVideo, concatVideo, normalizeVideoClip, sliceVideo, type VideoFade } from "./video.ts";

// ---------------------------------------------------------------------------
// 対応していない構成の検出
// ---------------------------------------------------------------------------

function assertSupported(project: Project): void {
  if (![1, 2].includes(project.settings.channels)) unsupported("more than two audio channels");
  for (const track of project.tracks) {
    if (!track.clips.length || track.muted) continue;
    // 未知種別（プラグイン由来）はレンダーの時点で止める。読み込み・保存は通っている
    for (const clip of track.clips) {
      // ジェネレータも同じ扱い: 未登録の種別はここで初めて E_PLUGIN_MISSING になる（計画 P1-4）
      if (isGeneratorClip(clip)) assertGeneratorAvailable(clip.id, clip.generator);
      if (isOpaqueClip(clip)) pluginMissing(clip.id, String(clip.type));
    }
    // テキストトラックは映像合成の最後に ASS で焼く（§6）。ここでは置けるクリップ種別だけ確かめる
    if (track.kind === "text") {
      for (const clip of track.clips) if (!isTextClip(clip) && !isSubtitleClip(clip)) unsupported("generator clips");
      continue;
    }
    for (const clip of track.clips) {
      if (!isMediaClip(clip)) unsupported("text, subtitle or generator clips");
      if (clip.loop) unsupported("looped clips");
      if (clip.video?.lut) unsupported("3D LUTs");
    }
  }
}

// ---------------------------------------------------------------------------
// クリップの切り出し範囲（ハンドル延長）
// ---------------------------------------------------------------------------

interface ClipCut {
  clip: Clip;
  /** 素材の切り出し範囲（ハンドル延長込み） */
  srcIn: number;
  srcOut: number;
  /** タイムライン上の長さ */
  frames: number;
  /** 実際に前へ延ばせた量（タイムラインフレーム） */
  extIn: number;
}

/** `mode: handle` の延長を素材フレームへ換算する（速度変更時は `ext * speed`） */
function cutFor(clip: Clip, index: TransitionIndex): ClipCut {
  const { extIn, extOut } = clipHandles(clip.id, index);
  const speed = clip.speed;
  const srcExtIn = Math.min(clip.in_f, Math.round(extIn * speed));
  const realExtIn = speed === 1 ? srcExtIn : Math.round(srcExtIn / speed);
  return {
    clip,
    srcIn: clip.in_f - srcExtIn,
    srcOut: clip.out_f + Math.round(extOut * speed),
    frames: clipDurationF(clip) + realExtIn + extOut,
    extIn: realExtIn,
  };
}

// ---------------------------------------------------------------------------
// 映像
// ---------------------------------------------------------------------------

interface PlacedGroup {
  group: ClipGroup<Clip>;
  start_f: number;
  frames: number;
}

function videoGroups(project: Project, track: Track): { index: TransitionIndex; groups: PlacedGroup[] } {
  const index = indexTransitions(project.transitions, (t) => t.track === track.id);
  const clips = track.clips.filter(isMediaClip).sort((a, b) => a.start_f - b.start_f);
  const groups = groupByTransitions(clips, index).map((group) => {
    const first = group.clips[0]!;
    const last = group.clips[group.clips.length - 1]!;
    return { group, start_f: first.start_f, frames: clipEndF(last) - first.start_f };
  });
  return { index, groups };
}

/** 1 クリップを映像ストリームにする。`transform` / `opacity` があるものは背景の上に置く（§5） */
function clipStream(ctx: GraphContext, cut: ClipCut, overlayTrack: boolean): Stream {
  const v = cut.clip.video;
  const transform = (v?.transform ?? null) as Transform | null;
  const opacity = v?.opacity ?? 1;
  const keepAlpha = v?.keep_alpha ?? false;
  const placed = transform !== null;
  const alpha = placed || opacity < 1 || (overlayTrack && keepAlpha);
  const stream = normalizeVideoClip(ctx, cut, { fit: !placed, alpha });
  if (!placed || overlayTrack) return stream;
  // 下段トラックでは背景色の上に置いて全画面のストリームに戻す
  const background = blankVideo(ctx, cut.frames);
  return overlayStream(ctx, background, stream, 0, overlayPosition(transform, ctx.res));
}

/**
 * グループのうち `[from, to)`（グループ先頭からのフレーム）だけを作る。
 * トランジションもクリップフェードも無い単独クリップは、切り出しを素材側へたたみ込んで
 * 余計なデコード・スケールを避ける（プレビューのセグメント。docs/07 §11.1）。
 */
function groupStream(
  ctx: GraphContext,
  placed: PlacedGroup,
  index: TransitionIndex,
  overlayTrack: boolean,
  from: number,
  to: number,
): Stream {
  const only = placed.group.clips.length === 1 ? placed.group.clips[0]! : null;
  const fade = only?.video?.fade;
  if (only && !fade?.in_f && !fade?.out_f) {
    const cut = cutFor(only, index);
    const speed = only.speed;
    return clipStream(
      ctx,
      {
        ...cut,
        srcIn: cut.srcIn + Math.round(from * speed),
        srcOut: cut.srcIn + Math.round(to * speed),
        frames: to - from,
      },
      overlayTrack,
    );
  }
  const parts = placed.group.clips.map((clip) => clipStream(ctx, cutFor(clip, index), overlayTrack));
  return sliceVideo(ctx, foldXfade(ctx, parts, placed.group.transitions), from, to);
}

/**
 * フェード窓（タイムライン座標）をストリームのローカル座標へ落として `fade` を掛ける（docs/07 §4.3）。
 * 区間レンダーで窓が切れている場合は掛かる部分だけを近似的に適用する。
 */
function applyFade(
  ctx: GraphContext,
  stream: Stream,
  fade: VideoFade,
  streamStart: number,
  spanStart: number,
  spanEnd: number,
  alpha: boolean,
): Stream {
  const windows: Array<{ type: "in" | "out"; start: number; length: number }> = [];
  if (fade.in_f > 0) windows.push({ type: "in", start: spanStart, length: fade.in_f });
  if (fade.out_f > 0) windows.push({ type: "out", start: spanEnd - fade.out_f, length: fade.out_f });
  const filters: string[] = [];
  for (const w of windows) {
    let s = w.start - streamStart;
    let n = w.length;
    if (s < 0) {
      n += s;
      s = 0;
    }
    n = Math.min(n, stream.frames - s);
    if (n <= 0 || s >= stream.frames) continue;
    filters.push(`fade=t=${w.type}:s=${s}:n=${n}:color=${fade.color}${alpha ? ":alpha=1" : ""}`);
  }
  if (!filters.length) return stream;
  return { label: ctx.chain(stream.label, filters), frames: stream.frames };
}

/** 一番下の映像トラックを区間いっぱいの 1 本にする（ギャップは背景色。§4.1） */
function composeBaseTrack(ctx: GraphContext, track: Track, range: GraphRange, total: number): Stream {
  const { index, groups } = videoGroups(ctx.project, track);
  const pieces: Stream[] = [];
  let cursor = range.from_f;
  for (const placed of groups) {
    const end = placed.start_f + placed.frames;
    if (end <= range.from_f || placed.start_f >= range.to_f) continue;
    const from = Math.max(placed.start_f, range.from_f);
    const to = Math.min(end, range.to_f);
    if (from > cursor) pieces.push(blankVideo(ctx, from - cursor));
    pieces.push(groupStream(ctx, placed, index, false, from - placed.start_f, to - placed.start_f));
    cursor = to;
  }
  if (cursor < range.to_f) pieces.push(blankVideo(ctx, range.to_f - cursor));
  const joined = concatVideo(ctx, pieces);
  return applyFade(ctx, joined, track.fade, range.from_f, 0, total, false);
}

/** 上位の映像トラックを base に重ねる（§5） */
function overlayTrackOnto(ctx: GraphContext, base: Stream, track: Track, range: GraphRange): Stream {
  const { index, groups } = videoGroups(ctx.project, track);
  if (!groups.length) return base;
  const spanStart = groups[0]!.start_f;
  const spanEnd = groups[groups.length - 1]!.start_f + groups[groups.length - 1]!.frames;
  let out = base;
  for (const placed of groups) {
    const end = placed.start_f + placed.frames;
    if (end <= range.from_f || placed.start_f >= range.to_f) continue;
    const from = Math.max(placed.start_f, range.from_f);
    const to = Math.min(end, range.to_f);
    let item = groupStream(ctx, placed, index, true, from - placed.start_f, to - placed.start_f);
    item = applyFade(ctx, item, track.fade, from, spanStart, spanEnd, true);
    const transform = (placed.group.clips[0]!.video?.transform ?? null) as Transform | null;
    out = overlayStream(ctx, out, item, from - range.from_f, overlayPosition(transform, ctx.res));
  }
  return out;
}

function buildVideo(ctx: GraphContext, range: GraphRange, total: number): string {
  const frames = range.to_f - range.from_f;
  const tracks = ctx.project.tracks.filter((t) => t.kind === "video" && !t.muted && t.clips.length > 0);
  let base = tracks.length ? composeBaseTrack(ctx, tracks[0]!, range, total) : blankVideo(ctx, frames);
  for (const track of tracks.slice(1)) base = overlayTrackOnto(ctx, base, track, range);
  // テキスト・字幕は overlay の後、出力 format の前に 1 回だけ焼く（docs/07 §6）
  return ctx.chain(
    base.label,
    [`fps=${ctx.rate}`, `trim=end_frame=${frames}`, ctx.tb, ...textFilters(ctx), "format=yuv420p"],
    "V",
  );
}

// ---------------------------------------------------------------------------
// 音声
// ---------------------------------------------------------------------------

/**
 * `audio: crossfade` のトランジションを、リンクされた音声クリップの対に読み替える（§8.2）。
 * 映像クリップ同士のトランジションなので、`link` を辿って音声トラック上の対を作る。
 */
function audioTransitions(project: Project): Transition[] {
  const byId = new Map<string, { clip: Clip; kind: string }>();
  for (const track of project.tracks) {
    for (const clip of track.clips) if (isMediaClip(clip)) byId.set(clip.id, { clip, kind: track.kind });
  }
  const out: Transition[] = [];
  for (const tr of project.transitions) {
    if (tr.audio !== "crossfade") continue;
    const from = byId.get(tr.from);
    const to = byId.get(tr.to);
    if (!from || !to) continue;
    const a = from.kind === "audio" ? from.clip : from.clip.link ? byId.get(from.clip.link)?.clip : undefined;
    const b = to.kind === "audio" ? to.clip : to.clip.link ? byId.get(to.clip.link)?.clip : undefined;
    if (!a || !b) continue;
    out.push({ ...tr, from: a.id, to: b.id });
  }
  return out;
}

/**
 * 映像の先頭フレームを基準にしたとき、音声ストリームのサンプル 0 がどれだけ前にあるか（サンプル）。
 * 音声が映像より先に始まる素材では正、後に始まる素材では負。映像を持たない素材や、
 * ストリームごとの start_time を記録していない（#76 以前に import した）素材では 0（#76）。
 */
export function streamOffsetSamples(asset: Asset, sampleRate: number): number {
  if (asset.type !== "video") return 0;
  const v = asset.video?.start_s;
  const a = asset.audio?.start_s;
  if (typeof v !== "number" || typeof a !== "number") return 0;
  return Math.round((v - a) * sampleRate);
}

/**
 * 音声を組み立てる窓（タイムラインのサンプル座標）。区間レンダー（#77）では、区間の少し手前を原点にして
 * 窓の外のクリップを作らず、窓より前の部分もデコードしない。区間指定が無ければ原点 0・全長。
 */
interface AudioWindow {
  /** 窓の原点（タイムラインのサンプル）。グループはここを 0 として置く */
  origin: number;
  /** 窓の長さ（サンプル） */
  samples: number;
  /** タイムライン全体の長さ（サンプル。トラックフェードアウトの位置に使う） */
  total: number;
  /** 区間レンダーか（false なら今までどおりのグラフ） */
  partial: boolean;
}

/**
 * グループの先頭クリップを `skip` サンプル後ろから始めても、窓の中の音が変わらないか。
 * 速度変更・エフェクト（状態や時刻を持ちうる）は対象外。フェードイン中・フェードアウト中・
 * 次のクリップとのクロスフェードにかかる位置からは始めない。
 */
function canSkipHead(ctx: GraphContext, clip: Clip, samples: number, crossfade: number, skip: number): boolean {
  if (clip.speed !== 1 || (clip.effects?.length ?? 0) > 0) return false;
  const fade = clip.audio?.fade;
  if (fade && fade.in_f > 0 && ctx.samples(fade.in_f) > skip) return false;
  const fadeOut = fade && fade.out_f > 0 ? Math.min(ctx.samples(fade.out_f), samples) : 0;
  return skip <= samples - Math.max(fadeOut, crossfade, 1);
}

function audioGroupStream(
  ctx: GraphContext,
  group: ClipGroup<Clip>,
  index: TransitionIndex,
  win: AudioWindow,
): AudioStream | null {
  const cuts = group.clips.map((clip) => cutFor(clip, index));
  const lengths = cuts.map((cut) => ctx.samples(cut.frames));
  const crossfades = group.transitions.map((t) => ctx.samples(t.duration_f));
  const first = group.clips[0]!;
  const groupStart = ctx.samples(first.start_f - cuts[0]!.extIn) + (first.audio?.offset_smp ?? 0);
  if (win.partial) {
    // 窓に 1 サンプルもかからないグループは作らない（重なり分を引かない長さで見るので安全側）
    const groupEnd = groupStart + lengths.reduce((n, l) => n + l, 0);
    if (groupEnd <= win.origin || groupStart >= win.origin + win.samples) return null;
  }
  // 窓より前にはみ出す先頭クリップは、窓の原点から始める（その前をデコードしない。#77）
  const want = win.origin - groupStart;
  const skip = win.partial && want > 0 && canSkipHead(ctx, first, lengths[0]!, crossfades[0] ?? 0, want) ? want : 0;

  const parts: AudioStream[] = [];
  group.clips.forEach((clip, i) => {
    const cut = cuts[i]!;
    const asset = ctx.asset(clip.asset);
    if (asset.type === "image") throw new MontashError("E_USAGE", `clip "${clip.id}" has no audio stream`);
    // in/out は映像の先頭フレームを 0 とする時刻。音声の start_time が映像とずれている素材では、
    // 同じ時刻の音声を読むために切り出し位置をそのぶん動かす（#76）
    const offset = streamOffsetSamples(asset, ctx.sampleRate);
    const rawStart = ctx.samples(cut.srcIn) + offset;
    const end = ctx.samples(cut.srcOut) + offset;
    let start = Math.max(0, rawStart);
    let lead = start - rawStart;
    const head = i === 0 ? skip : 0;
    if (head > 0) {
      // 先頭の無音（lead）から先に消費し、残りを素材の切り出し位置に足す（速度 1 なのでサンプルは 1:1）
      const fromSource = Math.max(0, head - lead);
      lead = Math.max(0, lead - head);
      start += fromSource;
    }
    // in 点の手前まで入力シークする（#75）。シーク後のサンプル 0 は元の音声の fromSample 目
    const seek = audioInputSeek(ctx, asset, start);
    const input = ctx.addInput([...(seek?.args ?? []), "-i", ctx.opts.source(asset)]);
    const fade = clip.audio?.fade;
    parts.push(
      normalizeAudioClip(ctx, {
        stream: `${input}:a:0`,
        startSample: start - (seek?.fromSample ?? 0),
        sourceSamples: Math.max(0, end - start),
        leadSamples: lead,
        samples: lengths[i]! - head,
        gainDb: clip.audio?.gain_db ?? 0,
        // 先頭を飛ばしたクリップのフェードインは飛ばした部分で終わっている（canSkipHead）
        fade: head > 0 && fade ? { ...fade, in_f: 0 } : fade,
        speed: clip.speed,
        pitchKeep: clip.pitch_keep,
        effects: clip.effects,
        clipId: clip.id,
      }),
    );
  });
  const folded = foldAcrossfade(ctx, parts, crossfades);
  return delayAudio(ctx, folded, groupStart + skip - win.origin);
}

/**
 * `--simple` ダッキングの下げ幅（dB）。
 * コンプレッサの静的特性 `gain = (L - T) * (1 - 1/R)` を、サイドチェインの実測ピーク L で近似する。
 */
function simpleDuckDb(duck: Ducking, levelDb: number): number {
  const reduction = Math.max(0, (levelDb - duck.threshold_db) * (1 - 1 / Math.max(1, duck.ratio)));
  return duck.makeup_db - Math.min(reduction, 40);
}

/**
 * トラック合成にダッキングを掛ける（docs/07 §8.3）。
 * サイドチェイン側は `asplit` で複製し、片方を `sidechaincompress` の 2 入力目にする
 * （サイドチェイン自身も最終ミックスに残るため）。
 */
function applyDucking(ctx: GraphContext, byTrack: Map<string, AudioStream>, originS = 0): void {
  for (const duck of ctx.project.audio.ducking) {
    const target = byTrack.get(duck.target);
    if (!target) {
      ctx.warn("W_DUCK_TRACK_EMPTY", `ducking "${duck.id}": target track "${duck.target}" has no audible clip`);
      continue;
    }
    if (duck.target === duck.sidechain) {
      ctx.warn("W_DUCK_NO_SIDECHAIN", `ducking "${duck.id}": target and sidechain are the same track`);
      continue;
    }
    const analysis = ctx.opts.ducking?.[duck.id];
    // `--simple`: sidechaincompress が使えない環境向けのフォールバック（事前解析した発話区間を volume で下げる）
    if (duck.simple === true) {
      if (!analysis) {
        ctx.warn("W_DUCK_ANALYSIS_MISSING", `ducking "${duck.id}": no sidechain analysis; --simple ducking skipped`);
        continue;
      }
      // 発話区間はタイムラインの秒。区間レンダーでは窓の原点を引く（#77）
      const windows = originS
        ? analysis.windows.map((w) => ({ ...w, from: w.from - originS, to: w.to - originS }))
        : analysis.windows;
      byTrack.set(duck.target, simpleDuck(ctx, target, windows, simpleDuckDb(duck, analysis.level_db)));
      continue;
    }
    const sidechain = byTrack.get(duck.sidechain);
    if (!sidechain) {
      ctx.warn("W_DUCK_NO_SIDECHAIN", `ducking "${duck.id}": sidechain track "${duck.sidechain}" has no audible clip`);
      continue;
    }
    const [kept, copy] = splitAudio(ctx, sidechain, 2);
    byTrack.set(duck.sidechain, kept!);
    byTrack.set(
      duck.target,
      sidechainDuck(ctx, target, copy!, {
        thresholdDb: duck.threshold_db,
        ratio: duck.ratio,
        attackMs: duck.attack_ms,
        releaseMs: duck.release_ms,
        makeupDb: duck.makeup_db,
      }),
    );
  }
}

/** 1 本の音声トラックを合成する（クリップ正規化 → acrossfade → adelay → amix → トラックゲイン・フェード） */
function buildAudioTrack(
  ctx: GraphContext,
  track: Track,
  index: TransitionIndex,
  win: AudioWindow,
): AudioStream | null {
  const clips = track.clips
    .filter(isMediaClip)
    .filter((c) => !c.audio?.muted)
    .sort((a, b) => a.start_f - b.start_f);
  if (!clips.length) return null;
  const groups = groupByTransitions(clips, index)
    .map((group) => audioGroupStream(ctx, group, index, win))
    .filter((g): g is AudioStream => g !== null);
  const samples = win.samples;
  const gain = ctx.project.audio.track_gain_db[track.id] ?? 0;
  let mixed = fitAudio(ctx, mixAudio(ctx, groups, samples), samples, gain ? [`volume=${gain}dB`] : []);
  // トラックフェード（`montash fade --track A1` / `--with-audio`）。位置はタイムライン座標なので窓の原点を引く
  // （窓の原点はフェードの始まりより後ろに置かない。trackFadeStarts / buildAudio）
  const fades: string[] = [];
  if (track.fade.in_f > 0) fades.push(`afade=t=in:ss=${0 - win.origin}:ns=${ctx.samples(track.fade.in_f)}:curve=tri`);
  if (track.fade.out_f > 0) {
    const n = ctx.samples(track.fade.out_f);
    fades.push(`afade=t=out:ss=${win.total - n - win.origin}:ns=${n}:curve=tri`);
  }
  if (fades.length) mixed = { label: ctx.chain(mixed.label, fades, "a"), samples };
  return mixed;
}

/** 区間の何秒手前から音声を組み立てるか（ダッキングの立ち上がり・リリースなど、前の音の影響を残す余白） */
export const AUDIO_RANGE_MARGIN_S = 10;

/** 音声トラックのフェードが始まる位置（タイムラインのサンプル）。窓の原点はこれより後ろに置かない */
function trackFadeStarts(ctx: GraphContext, total: number): number[] {
  const out: number[] = [];
  for (const track of ctx.project.tracks) {
    if (track.kind !== "audio" || track.muted || !track.clips.length) continue;
    if (track.fade.in_f > 0) out.push(0);
    if (track.fade.out_f > 0) out.push(total - ctx.samples(track.fade.out_f));
  }
  return out;
}

function buildAudio(ctx: GraphContext, total: number, range?: GraphRange): string {
  const totalSamples = ctx.samples(total);
  let win: AudioWindow = { origin: 0, samples: totalSamples, total: totalSamples, partial: false };
  let cut: { start: number; end: number } | undefined;
  if (range) {
    const from = ctx.samples(range.from_f);
    const to = ctx.samples(range.to_f);
    let origin = Math.max(0, from - Math.round(AUDIO_RANGE_MARGIN_S * ctx.sampleRate));
    for (const at of trackFadeStarts(ctx, totalSamples)) if (at < from) origin = Math.min(origin, Math.max(0, at));
    win = { origin, samples: to - origin, total: totalSamples, partial: true };
    cut = { start: from - origin, end: to - origin };
  }
  const index = indexTransitions(audioTransitions(ctx.project));
  // トラック ID → 合成済みストリーム（ダッキングで差し替えても合成順は変わらない）
  const byTrack = new Map<string, AudioStream>();
  for (const track of ctx.project.tracks) {
    if (track.kind !== "audio" || track.muted || !track.clips.length) continue;
    const stream = buildAudioTrack(ctx, track, index, win);
    if (stream) byTrack.set(track.id, stream);
  }
  applyDucking(ctx, byTrack, win.origin / ctx.sampleRate);
  const extra = [
    // 区間レンダー: 窓から区間だけを切り出してから、マスターゲインと loudnorm を掛ける（loudnorm は区間で測る）
    ...(cut ? [`atrim=start_sample=${cut.start}:end_sample=${cut.end}`, "asetpts=PTS-STARTPTS"] : []),
    `volume=${ctx.project.audio.master_gain_db}dB`,
  ];
  if (ctx.opts.loudnorm) extra.push(...loudnormFilters(ctx, ctx.opts.loudnorm));
  const length = cut ? cut.end - cut.start : win.samples;
  const master = fitAudio(ctx, mixAudio(ctx, [...byTrack.values()], win.samples), length, extra);
  return `[${master.label}]`;
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

export function buildGraph(project: Project, opts: GraphOptions): FilterGraph {
  const total = timelineDurationF(project);
  if (!total)
    throw new MontashError("E_EMPTY_TIMELINE", "cannot build a filter graph for an empty timeline", {
      hint: "Use `montash clip add` first.",
    });
  assertSupported(project);
  const wantVideo = opts.video ?? true;
  const wantAudio = opts.audio ?? true;
  if (!wantVideo && !wantAudio) throw new MontashError("E_USAGE", "a filter graph needs video, audio or both");
  const range = opts.range ?? { from_f: 0, to_f: total };
  if (
    !Number.isSafeInteger(range.from_f) ||
    !Number.isSafeInteger(range.to_f) ||
    range.from_f < 0 ||
    range.to_f <= range.from_f ||
    range.to_f > total
  )
    throw new MontashError("E_USAGE", `invalid render range f:${range.from_f}..f:${range.to_f} (timeline is ${total})`);

  const ctx = new GraphContext(project, opts);
  const mapVideo = wantVideo ? `[${buildVideo(ctx, range, total)}]` : "";
  const mapAudio = wantAudio ? buildAudio(ctx, total, opts.range) : "";
  return {
    inputs: ctx.inputs,
    filterComplex: ctx.chains.join(";"),
    mapVideo,
    mapAudio,
    totalFrames: range.to_f - range.from_f,
    fps: ctx.fps,
    resolution: ctx.res,
    warnings: ctx.warnings,
  };
}
