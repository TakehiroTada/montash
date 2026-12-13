/**
 * カット点の候補（#81）の純関数と、ffmpeg 出力のパース。
 */
import { expect, test } from "bun:test";
import { suggestCuts, topCuts } from "../../../src/core/cuts.ts";
import { parseScenes, parseSilences } from "../../../src/ffmpeg/cut-detect.ts";
import { labelDecimals, layoutTiles, sheetLabel, sheetTimes } from "../../../src/ffmpeg/sheet.ts";

test("a long silence becomes a candidate at the point where speech resumes, with nearby scene changes as evidence", () => {
  const out = suggestCuts(
    [
      { from: 630, to: 772, duration: 142 },
      { from: 100, to: 103, duration: 3 },
    ],
    [
      { time: 775, score: 0.2 },
      { time: 768, score: 0.35 },
      { time: 2000, score: 0.5 },
      { time: 3000, score: 0.2 },
    ],
  );
  expect(out).toHaveLength(2);
  // 3 秒の無音は既定（5 秒）に届かない。0.2 の場面転換は単独では候補にならない
  expect(out[0]).toEqual({
    time_s: 772,
    score: 1.35,
    reasons: ["silence", "scene"],
    silence: { from: 630, to: 772, duration: 142 },
    scene: { time: 768, score: 0.35 },
  });
  expect(out[1]).toEqual({ time_s: 2000, score: 0.5, reasons: ["scene"], scene: { time: 2000, score: 0.5 } });
});

test("a scene change used as a silence's evidence is not listed again on its own", () => {
  const out = suggestCuts([{ from: 10, to: 20, duration: 10 }], [{ time: 19, score: 0.9 }]);
  expect(out).toHaveLength(1);
  expect(out[0]!.reasons).toEqual(["silence", "scene"]);
});

test("topCuts keeps the strongest candidates in time order", () => {
  const all = suggestCuts(
    [
      { from: 0, to: 6, duration: 6 },
      { from: 100, to: 160, duration: 60 },
      { from: 300, to: 310, duration: 10 },
    ],
    [],
  );
  expect(topCuts(all, 2).map((c) => c.time_s)).toEqual([160, 310]);
});

test("silencedetect and scene metadata lines are read with the analysed range's offset", () => {
  const silences = parseSilences(
    [
      "[silencedetect @ 0x1] silence_start: 12.5",
      "[silencedetect @ 0x1] silence_end: 19.75 | silence_duration: 7.25",
      "[silencedetect @ 0x1] silence_start: 95",
    ],
    1000,
    1100,
  );
  expect(silences).toEqual([
    { from: 1012.5, to: 1019.75, duration: 7.25 },
    // 末尾まで無音のまま終わった区間は、解析範囲の終わりで閉じる
    { from: 1095, to: 1100, duration: 5 },
  ]);
  const scenes = parseScenes(
    [
      "[Parsed_metadata_2 @ 0x2] frame:3    pts:1234  pts_time:5.85",
      "[Parsed_metadata_2 @ 0x2] lavfi.scene_score=0.412",
      "[Parsed_metadata_2 @ 0x2] frame:9    pts:9999  pts_time:17.55",
      "[Parsed_metadata_2 @ 0x2] lavfi.scene_score=0.130",
    ],
    60,
  );
  expect(scenes).toEqual([
    { time: 65.85, score: 0.412 },
    { time: 77.55, score: 0.13 },
  ]);
});

test("contact sheet times, labels and tile positions", () => {
  expect(sheetTimes(0, 180, 60)).toEqual([0, 60, 120]);
  expect(sheetTimes(10, 11.6, 0.5)).toEqual([10, 10.5, 11, 11.5]);
  expect(sheetLabel(3725)).toBe("1:02:05");
  expect(sheetLabel(65.25, 1)).toBe("0:01:05.2");
  expect(labelDecimals([0, 60, 120])).toBe(0);
  expect(labelDecimals([0, 0.5, 1])).toBe(1);
  const tiles = layoutTiles([0, 60, 120, 180, 240, 300, 360], 3);
  expect(tiles.map((t) => [t.row, t.col])).toEqual([
    [0, 0],
    [0, 1],
    [0, 2],
    [1, 0],
    [1, 1],
    [1, 2],
    [2, 0],
  ]);
  expect(tiles[6]!.label).toBe("0:06:00");
});
