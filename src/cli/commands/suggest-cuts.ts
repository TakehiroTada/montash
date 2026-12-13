/**
 * `montash suggest cuts --asset <id>` — 長尺素材の区切り候補（#81、core/cuts.ts、ffmpeg/cut-detect.ts）。
 *
 * 無音区間と場面転換を測り、区切りの候補を時刻と根拠つきで出す。タイムラインには触れない
 * （`suggest highlights` と同じく `mutates: false`）。候補ごとに、その前後を細かく見るための
 * `assets sheet` のコマンドを添える。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { CUT_DEFAULTS, type CutCandidate, suggestCuts, topCuts } from "../../core/cuts.ts";
import { loadProject, projectPaths } from "../../core/project.ts";
import type { Asset } from "../../core/schema.ts";
import { framesToSeconds } from "../../core/time.ts";
import { resolveAssetPath } from "../../core/validate.ts";
import { detectScenes, detectSilences } from "../../ffmpeg/cut-detect.ts";
import { locateBinaries } from "../../ffmpeg/locate.ts";
import { proxyState } from "../../ffmpeg/proxy.ts";
import { sheetLabel } from "../../ffmpeg/sheet.ts";
import { defineCommand } from "../define-command.ts";
import { errors, MontashError } from "../errors.ts";
import { parseTimeInput } from "../time-input.ts";

type Args = Record<string, unknown>;

function seconds(args: Args, name: string, fps: { num: number; den: number }): number | undefined {
  const raw = args[name];
  if (raw === undefined) return undefined;
  const parsed = parseTimeInput(String(raw), fps, { allowRelative: false, allowEnd: false });
  if (parsed.value.kind !== "absolute") throw errors.usage(`--${name} needs an absolute time`);
  return framesToSeconds(parsed.value.frames, fps);
}

function num(args: Args, name: string, fallback: number, check: (v: number) => boolean, what: string): number {
  const camel = name.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
  const raw = args[camel] ?? args[name];
  const v = raw === undefined ? fallback : Number(raw);
  if (!Number.isFinite(v) || !check(v)) throw errors.usage(`--${name} must be ${what}`);
  return v;
}

function describe(c: CutCandidate): string {
  const parts: string[] = [];
  if (c.silence)
    parts.push(`silence ${c.silence.duration.toFixed(1)}s (${sheetLabel(c.silence.from)}–${sheetLabel(c.silence.to)})`);
  if (c.scene) parts.push(`scene ${c.scene.score.toFixed(2)} at ${sheetLabel(c.scene.time, 1)}`);
  return parts.join(" + ");
}

export const suggestCutsCommand = defineCommand({
  path: "suggest cuts",
  summary: "propose cut points in a long recording from long silences and scene changes",
  description:
    "Reads only: it never touches the timeline. Measures silences (audio only) and scene changes " +
    "(keyframes only, so positions are as precise as the keyframe interval) and lists candidates with the evidence. " +
    "Each candidate's time_s is where speech resumes (a good in point); silence.from is where it stopped " +
    "(a good out point). Look closer with `assets sheet --from --to --every 5`, then place clips yourself.",
  workflows: ["W-23"],
  mutates: false,
  options: {
    asset: { type: "string", describe: "video or audio asset to analyse", required: true },
    from: { type: "string", describe: "start of the part to analyse (default 0)", time: true },
    to: { type: "string", describe: "end of the part to analyse (default: end of the asset)", time: true },
    "min-silence": {
      type: "number",
      describe: `shortest silence to report, in seconds (default ${CUT_DEFAULTS.minSilence})`,
    },
    "noise-db": { type: "number", describe: "silence threshold in dBFS (default -40)" },
    scene: {
      type: "number",
      describe: `scene score (0-1) for a scene change on its own to be a candidate (default ${CUT_DEFAULTS.sceneThreshold})`,
    },
    window: {
      type: "number",
      describe: `seconds around a silence in which scene changes count as its evidence (default ${CUT_DEFAULTS.window})`,
    },
    scenes: { type: "boolean", describe: "detect scene changes (--no-scenes: silences only, faster)", default: true },
    top: { type: "number", describe: "keep only the N strongest candidates (listed in time order)" },
  },
  examples: [
    { cmd: "montash suggest cuts --asset rec --json", note: "long silences + scene changes, with times" },
    { cmd: "montash suggest cuts --asset rec --min-silence 8 --top 12", note: "a dozen strongest breaks" },
  ],
  async handler(ctx, args: Args) {
    const dir = ctx.requireProjectDir();
    const project = await loadProject(dir);
    const fps = project.settings.fps;
    const id = String(args.asset);
    const asset = project.assets[id] as Asset | undefined;
    if (!asset)
      throw new MontashError("E_ASSET_NOT_FOUND", `asset "${id}" does not exist`, {
        hint: "Use `montash assets list` to see asset IDs.",
      });
    if (asset.type !== "video" && asset.type !== "audio")
      throw errors.usage(`suggest cuts needs a video or audio asset ("${id}" is ${asset.type})`);
    const duration =
      asset.duration_s ?? (asset.duration_f != null ? framesToSeconds(asset.duration_f, fps) : undefined);
    if (duration == null) throw errors.usage(`asset "${id}" has no known duration`);
    const from = seconds(args, "from", fps) ?? 0;
    const to = Math.min(seconds(args, "to", fps) ?? duration, duration);
    if (!(to > from)) throw errors.usage(`--to must be after --from (got ${from}s..${to}s)`);

    const minSilence = num(args, "min-silence", CUT_DEFAULTS.minSilence, (v) => v > 0, "positive");
    const noiseDb = num(args, "noise-db", -40, (v) => v < 0, "negative (dBFS)");
    const sceneThreshold = num(args, "scene", CUT_DEFAULTS.sceneThreshold, (v) => v > 0 && v <= 1, "in (0, 1]");
    const window = num(args, "window", CUT_DEFAULTS.window, (v) => v >= 0, "zero or more");
    const top =
      args.top === undefined
        ? undefined
        : num(args, "top", 0, (v) => Number.isSafeInteger(v) && v > 0, "a positive integer");
    const wantScenes = args.scenes !== false && asset.type === "video";

    // 場面転換はプロキシ（あれば）から読む。無音は元の素材から（プロキシの音声は同じだが、無ければ元を読む）
    const original = resolveAssetPath(dir, asset.path);
    const offset =
      asset.type === "video" ? (asset.video?.start_s ?? asset.start_time_s ?? 0) - (asset.start_time_s ?? 0) : 0;
    const audioOffset = (asset.audio?.start_s ?? asset.start_time_s ?? 0) - (asset.start_time_s ?? 0);
    const proxyPath = join(projectPaths(dir).cacheDir, asset.id, "proxy.mp4");
    const useProxy =
      asset.type === "video" &&
      existsSync(proxyPath) &&
      (await proxyState(dir, asset, project).catch(() => "missing")) === "ready";

    if (ctx.globals.dryRun)
      return {
        result: {
          dry_run: true,
          asset: id,
          from_s: from,
          to_s: to,
          scenes: wantScenes,
          scene_source: useProxy ? "proxy" : "original",
        },
        human: `would analyse ${id} ${sheetLabel(from)}–${sheetLabel(to)} (silence${wantScenes ? " + scenes" : ""})`,
      };

    const bins = locateBinaries({ ...ctx.globals, env: ctx.env });
    // 無音は音声ストリームの時刻で測るので、映像の時間軸へ直す（音声の先頭が映像より前なら正）
    const audioShift = offset - audioOffset;
    const [silences, scenes] = await Promise.all([
      detectSilences(
        bins,
        { path: original, seekOffsetS: audioOffset, from: from + audioShift, to: to + audioShift },
        { noiseDb, minSilence },
      ).then((spans) => spans.map((s) => ({ ...s, from: s.from - audioShift, to: s.to - audioShift }))),
      wantScenes
        ? detectScenes(
            bins,
            { path: useProxy ? proxyPath : original, seekOffsetS: useProxy ? 0 : offset, from, to },
            // 単独の候補にならないスコアも、無音の根拠としては使うので低めに拾う
            { minScore: Math.min(0.1, sceneThreshold) },
          )
        : Promise.resolve([]),
    ]);
    const all = suggestCuts(silences, scenes, { minSilence, sceneThreshold, window });
    const candidates = top === undefined ? all : topCuts(all, top);
    const items = candidates.map((c) => {
      const at = Math.max(0, Math.floor(c.time_s) - 30);
      return {
        ...c,
        label: sheetLabel(c.time_s),
        look: `montash assets sheet ${id} --from ${at} --to ${at + 60} --every 5 -o out/${id}-${Math.round(c.time_s)}.jpg`,
      };
    });
    return {
      result: {
        asset: id,
        from_s: from,
        to_s: to,
        options: { min_silence: minSilence, noise_db: noiseDb, scene: sceneThreshold, window, scenes: wantScenes },
        scene_source: wantScenes ? (useProxy ? "proxy" : "original") : null,
        silences: silences.length,
        scene_changes: scenes.length,
        candidates: items,
      },
      human: [
        `${items.length} cut candidate(s) in ${id} ${sheetLabel(from)}–${sheetLabel(to)}`,
        ...items.map((c) => `  ${c.label}  score ${c.score.toFixed(2)}  ${describe(c)}`),
        "time = where speech resumes (in point); silence start = where it stopped (out point).",
        "montash does not place cuts; look closer with `assets sheet --from --to --every 5`, then `clip add`.",
      ].join("\n"),
    };
  },
});
