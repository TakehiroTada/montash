/**
 * `montash assets sheet <id>` — 素材のコンタクトシート（#81、src/ffmpeg/sheet.ts）。
 *
 * 長尺の録画からカット点を探すための一覧画像。`--every 60` で全体を見て、怪しいところを
 * `--from/--to --every 5` で細かく見直す、という使い方を想定する。タイムラインには触れない。
 */
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { loadProject, projectPaths } from "../../core/project.ts";
import type { Asset } from "../../core/schema.ts";
import { framesToSeconds } from "../../core/time.ts";
import { resolveAssetPath } from "../../core/validate.ts";
import { locateBinaries } from "../../ffmpeg/locate.ts";
import { proxyState } from "../../ffmpeg/proxy.ts";
import { buildSheet, sheetTimes } from "../../ffmpeg/sheet.ts";
import { defineCommand } from "../define-command.ts";
import { errors, MontashError, type Warning, warning } from "../errors.ts";
import { parseTimeInput } from "../time-input.ts";

type Args = Record<string, unknown>;

/** 素材の時刻（秒）。`--every 60` / `--from 1:05:00` / `f:300`（プロジェクト fps） */
function seconds(args: Args, name: string, fps: { num: number; den: number }): number | undefined {
  const raw = args[name];
  if (raw === undefined) return undefined;
  const parsed = parseTimeInput(String(raw), fps, { allowRelative: false, allowEnd: false });
  if (parsed.value.kind !== "absolute") throw errors.usage(`--${name} needs an absolute time`);
  return framesToSeconds(parsed.value.frames, fps);
}

function positiveInt(args: Args, name: string, fallback: number): number {
  const v = args[name] === undefined ? fallback : Number(args[name]);
  if (!Number.isSafeInteger(v) || v < 1) throw errors.usage(`--${name} must be a positive integer`);
  return v;
}

export const assetsSheet = defineCommand({
  path: "assets sheet",
  summary: "write a contact sheet (frames every N seconds, tiled) of a video asset to find cut points",
  description:
    "Grabs one frame every --every seconds between --from and --to and tiles them into one image. " +
    "The result lists every tile with its time and row/column, so a reader never has to count tiles. " +
    "Times are burnt in when ffmpeg has drawtext. Uses the proxy when it is ready (fast), otherwise the source.",
  workflows: ["W-23"],
  mutates: false,
  positionals: [{ name: "id", describe: "video asset ID", required: true }],
  options: {
    output: { type: "string", alias: "o", describe: "output image (.jpg / .png)", required: true },
    every: { type: "string", describe: "seconds between frames (default 60)", time: true },
    from: { type: "string", describe: "first frame time (default 0)", time: true },
    to: { type: "string", describe: "stop before this time (default: end of the asset)", time: true },
    cols: { type: "number", describe: "tiles per row (default 6)" },
    width: { type: "number", describe: "width of one tile in px (default 320)" },
    label: { type: "boolean", describe: "burn the time into each tile (--no-label to skip)", default: true },
    proxy: {
      type: "boolean",
      describe: "read the proxy when it is ready (--no-proxy reads the source)",
      default: true,
    },
    jobs: { type: "number", describe: "frames to grab at once (default 4)" },
    overwrite: { type: "boolean", describe: "replace an existing image" },
  },
  examples: [
    { cmd: "montash assets sheet rec --every 60 -o out/rec-sheet.jpg --json", note: "one frame a minute" },
    { cmd: "montash assets sheet rec --from 1:04:00 --to 1:07:00 --every 5 -o out/around-1h05.jpg" },
  ],
  async handler(ctx, args: Args) {
    const dir = ctx.requireProjectDir();
    const project = await loadProject(dir);
    const id = String(args.id);
    const asset = project.assets[id] as Asset | undefined;
    if (!asset)
      throw new MontashError("E_ASSET_NOT_FOUND", `asset "${id}" does not exist`, {
        hint: "Use `montash assets list` to see asset IDs.",
      });
    if (asset.type !== "video") throw errors.usage(`assets sheet needs a video asset ("${id}" is ${asset.type})`);
    const fps = project.settings.fps;
    const duration =
      asset.duration_s ?? (asset.duration_f != null ? framesToSeconds(asset.duration_f, fps) : undefined);
    if (duration == null) throw errors.usage(`asset "${id}" has no known duration; run \`montash assets relink\``);

    const every = seconds(args, "every", fps) ?? 60;
    if (!(every > 0)) throw errors.usage("--every must be positive");
    const from = seconds(args, "from", fps) ?? 0;
    const to = Math.min(seconds(args, "to", fps) ?? duration, duration);
    if (!(to > from)) throw errors.usage(`--to must be after --from (got ${from}s..${to}s, asset is ${duration}s)`);
    const cols = positiveInt(args, "cols", 6);
    const width = positiveInt(args, "width", 320);
    if (width % 2) throw errors.usage("--width must be even");
    const jobs = positiveInt(args, "jobs", 4);
    const times = sheetTimes(from, to, every);
    if (times.length > 2000)
      throw errors.usage(`that is ${times.length} frames; use a larger --every or a shorter --from/--to`);

    const output = resolve(ctx.cwd, String(args.output));
    if (existsSync(output) && !args.overwrite)
      throw new MontashError("E_OUTPUT_EXISTS", `output exists: ${output}`, { hint: "Use --overwrite." });

    // プロキシ（プロジェクト fps・start 0 で作られている）があればそれを読む。
    // 元の素材は、素材の時刻（映像の先頭が 0）にコンテナと映像の開始時刻の差を足してシークする
    const proxyPath = join(projectPaths(dir).cacheDir, asset.id, "proxy.mp4");
    const useProxy =
      args.proxy !== false &&
      existsSync(proxyPath) &&
      (await proxyState(dir, asset, project).catch(() => "missing")) === "ready";
    const path = useProxy ? proxyPath : resolveAssetPath(dir, asset.path);
    const seekOffsetS = useProxy ? 0 : (asset.video?.start_s ?? asset.start_time_s ?? 0) - (asset.start_time_s ?? 0);

    const bins = locateBinaries({ ...ctx.globals, env: ctx.env });
    const warnings: Warning[] = [];
    if (ctx.globals.dryRun)
      return {
        result: { dry_run: true, asset: id, source: useProxy ? "proxy" : "original", frames: times.length, cols },
        human: `would grab ${times.length} frames from ${useProxy ? "the proxy" : path} into ${output}`,
      };

    await mkdir(dirname(output), { recursive: true });
    const sheet = await buildSheet(bins, {
      path,
      seekOffsetS,
      times,
      cols,
      width,
      label: args.label !== false,
      output,
      concurrency: jobs,
    });
    if (args.label !== false && !sheet.labeled)
      warnings.push(
        warning("W_SHEET_UNLABELED", "times are not burnt into the tiles (ffmpeg has no usable drawtext)", {
          hint: "Read the times from `tiles[]` in --json (row/col/time_s), or install an ffmpeg with drawtext.",
        }),
      );
    if (!useProxy && args.proxy !== false)
      warnings.push(
        warning(
          "W_SHEET_SOURCE",
          "read the source file (no ready proxy); `montash proxy build` makes later sheets faster",
        ),
      );
    return {
      result: {
        asset: id,
        output,
        source: useProxy ? "proxy" : "original",
        every_s: every,
        from_s: from,
        to_s: to,
        cols,
        rows: sheet.rows,
        tile_width: width,
        labeled: sheet.labeled,
        tiles: sheet.tiles,
      },
      warnings,
      human: [
        `wrote ${output} (${sheet.tiles.length} frames, ${cols}x${sheet.rows}, every ${every}s from ${useProxy ? "the proxy" : "the source"})`,
        ...Array.from({ length: sheet.rows }, (_, r) => {
          const row = sheet.tiles.filter((t) => t.row === r);
          return `  row ${String(r).padStart(2)}: ${row.map((t) => t.label).join("  ")}`;
        }),
      ].join("\n"),
    };
  },
});
