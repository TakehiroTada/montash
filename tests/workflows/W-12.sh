#!/usr/bin/env bash
# W-12. 複数フォーマットで一括書き出し（docs/03-workflows.md W-12, docs/04 §14, docs/07 §9）
#   render presets → render --preset instagram-reel --reframe center --dry-run
#   → render batch --preset web-preview --preset instagram-reel:--reframe=center -o out/
#   → render split（1 本の長い素材を区間ごとのファイルへ。#77）/ render --from --to
source "$(dirname "$0")/lib.sh"

fixtures="$MONTASH_REPO/tests/fixtures"
bash "$MONTASH_REPO/scripts/make-fixtures.sh" "$fixtures" >/dev/null || exit 1
root=$(tmp_project_dir)
proj="$root/trip"

section "W-12 setup"
montash init "$proj" --fps 30 --resolution 320x180 --json >/dev/null
assert_exit 0 "init exits 0"
montash -C "$proj" import "$fixtures/a.mp4" --json >/dev/null
montash -C "$proj" clip add --asset a --in f:0 --duration f:30 --json >/dev/null
assert_exit 0 "clip add exits 0"

section "W-12 step 1: プリセット確認"
out=$(montash -C "$proj" render presets --json)
assert_exit 0 "render presets exits 0"
assert_json "$out" '.result.presets[0].name' 'youtube-1080p' "1 番目は youtube-1080p"
assert_json "$out" '.result.presets[2].name' 'instagram-reel' "instagram-reel がある"
assert_json "$out" '.result.presets[2].resolution.width' '1080' "instagram-reel は 1080x1920"
assert_json "$out" '.result.presets[2].resolution.height' '1920' "instagram-reel は 1080x1920"
assert_json "$out" '.result.presets[9].name' 'thumbnail' "docs/07 §9 + docs/04 §14 の 10 プリセット"
assert_json "$out" '.result.presets[10]' 'null' "プリセットはちょうど 10 種"

section "W-12 step 2: 縦動画のクロップ方針を決めて確認（--dry-run）"
out=$(montash -C "$proj" render --preset instagram-reel --reframe center -o "$proj/out/reel.mp4" --dry-run --json)
assert_exit 0 "dry-run exits 0"
assert_json "$out" '.result.dry_run' 'true' "計画だけを返す"
assert_json "$out" '.result.resolution.width' '1080' "出力は 1080x1920"
assert_json "$out" '.result.resolution.height' '1920' "出力は 1080x1920"
# docs/04 §14: result.command は配列（AI がそのまま渡せる。クォート事故がない）
assert_json "$out" '.result.command[1]' '-n' "command は配列（[ffmpeg, -n, ...]）"
filter=$(json_get "$out" '.result.filter_complex')
case "$filter" in
  *"crop="*"scale=1080:1920"*) pass "--reframe center で crop → scale が入る" ;;
  *) fail "--reframe の crop 式が見つからない" "filter_complex: ${filter:0:200}" ;;
esac
# --reframe を省略するとレターボックス（pad）
out=$(montash -C "$proj" render --preset instagram-reel -o "$proj/out/reel.mp4" --dry-run --json)
filter=$(json_get "$out" '.result.filter_complex')
case "$filter" in
  *"pad=1080:1920"*) pass "--reframe 省略時はレターボックス（pad）" ;;
  *) fail "レターボックスの pad が見つからない" "filter_complex: ${filter:0:200}" ;;
esac
assert_dir_exists "$proj" "dry-run は出力を作らない"
if [ -e "$proj/out/reel.mp4" ]; then fail "dry-run が出力を作ってしまった"; else pass "dry-run は出力を作らない"; fi

section "W-12 step 3: 一括実行"
out=$(montash -C "$proj" render batch \
  --preset "web-preview:--resolution=160x90,--preset-speed=ultrafast" \
  --preset "instagram-reel:--reframe=center,--resolution=90x160,--preset-speed=ultrafast" \
  -o "$proj/out" --progress none --json)
assert_exit 0 "render batch exits 0"
assert_json "$out" '.result.count' '2' "2 ファイル書き出す"
assert_json "$out" '.result.outputs[0].preset' 'web-preview' "1 本目は web-preview"
assert_json "$out" '.result.outputs[1].preset' 'instagram-reel' "2 本目は instagram-reel"
assert_json "$out" '.result.outputs[1].resolution.width' '90' "instagram-reel は縦（90x160）"
assert_json "$out" '.result.outputs[1].resolution.height' '160' "instagram-reel は縦（90x160）"
# プリセット名をファイル名サフィックスに（<project>_<preset>.mp4）
assert_file_exists "$proj/out/trip_web-preview.mp4" "trip_web-preview.mp4"
assert_file_exists "$proj/out/trip_instagram-reel.mp4" "trip_instagram-reel.mp4"

section "W-12 完了条件: 両方の出力が厳密検証を通る"
out=$(montash -C "$proj" render verify "$proj/out/trip_web-preview.mp4" --json)
assert_exit 0 "verify (web-preview) exits 0"
assert_json "$out" '.result.valid' 'true' "web-preview のフレーム数が一致"
out=$(montash -C "$proj" render verify "$proj/out/trip_instagram-reel.mp4" --json)
assert_exit 0 "verify (instagram-reel) exits 0"
assert_json "$out" '.result.valid' 'true' "instagram-reel のフレーム数が一致"

section "W-12 step 4: 区間ごとに別ファイルへ（render split / render --from --to。#77）"
long="$root/event"
montash init "$long" --fps 30 --resolution 320x180 --json >/dev/null
montash -C "$long" import "$fixtures/a.mp4" --id rec --json >/dev/null
montash -C "$long" clip add --asset rec --at 0 --json >/dev/null
assert_exit 0 "素材全体を 1 本置く"
cat > "$long/ranges.json" <<'JSON'
[{ "name": "part2", "from": "2", "to": "f:150" }]
JSON
out=$(montash -C "$long" render split --range "part1=0..2" --ranges "$long/ranges.json" \
  -o "$long/out/{name}.mp4" --preset web-preview --resolution 160x90 --preset-speed ultrafast \
  --parallel 2 --progress none --json)
assert_exit 0 "render split exits 0"
assert_json "$out" '.result.count' '2' "2 区間を 2 ファイルに"
assert_json "$out" '.result.outputs[0].name' 'part1' "--range の区間が先"
assert_json "$out" '.result.outputs[0].duration_f' '60' "part1 は 60 フレーム"
assert_json "$out" '.result.outputs[0].valid' 'true' "part1 はフレーム数・音声尺の検証を通る"
assert_json "$out" '.result.outputs[1].name' 'part2' "--ranges の区間が後"
assert_json "$out" '.result.outputs[1].duration_f' '90' "part2 は 90 フレーム"
assert_json "$out" '.result.outputs[1].valid' 'true' "part2 はフレーム数・音声尺の検証を通る"
assert_file_exists "$long/out/part1.mp4" "part1.mp4"
assert_file_exists "$long/out/part2.mp4" "part2.mp4"
out=$(montash -C "$long" render verify "$long/out/part2.mp4" --from 2 --json)
assert_exit 0 "render verify --from で区間の出力を検証できる"
assert_json "$out" '.result.expected_frames' '90' "区間のフレーム数と比べる"
out=$(montash -C "$long" render verify "$long/out/part2.mp4" --json)
assert_exit 5 "区間の出力を全尺として検証すると失敗する"
# 速い検証（パケット数。#80）
out=$(montash -C "$long" render verify "$long/out/part2.mp4" --from 2 --fast --json)
assert_exit 0 "render verify --fast exits 0"
assert_json "$out" '.result.method' 'fast' "パケット数で数える"
assert_json "$out" '.result.actual_frames' '90' "数は全デコードと同じ"
out=$(montash -C "$long" render --from 0 --to 1 -o "$long/out/fast.mp4" --preset web-preview \
  --resolution 160x90 --preset-speed ultrafast --verify fast --progress none --json)
assert_exit 0 "render --verify fast exits 0"
assert_json "$out" '.result.method' 'fast' "render の自動検証も速いモード"
assert_json "$out" '.result.valid' 'true' "30 フレームで検証を通る"
out=$(montash -C "$long" render --from 0 --to 1 -o "$long/out/none.mp4" --preset web-preview \
  --resolution 160x90 --preset-speed ultrafast --verify none --progress none --json)
assert_exit 0 "render --verify none exits 0"
assert_json "$out" '.result.valid' 'null' "検証しない"
case "$out" in
  *'"W_VERIFY_SKIPPED"'*) pass "検証しなかったことを警告で知らせる" ;;
  *) fail "検証しなかったことを警告で知らせる" "warnings に W_VERIFY_SKIPPED が無い" ;;
esac
# render --from/--to（1 区間）。dry-run の音声グラフは区間だけを切り出す
out=$(montash -C "$long" render --from 1 --to 3.5 -o "$long/out/mid.mp4" --preset web-preview --dry-run --json)
assert_exit 0 "render --from --to --dry-run exits 0"
assert_json "$out" '.result.duration_f' '75' "1〜3.5 秒は 75 フレーム"
assert_json "$out" '.result.verifiable' 'true' "区間レンダーも検証の対象"
out=$(montash -C "$long" render split --range "x=0..1" --range "x=1..2" -o "$long/out/{name}.mp4" --dry-run --json)
assert_exit 2 "区間名の重複は使い方の誤り"
out=$(montash -C "$long" render split --range "a=0..1" --range "b=1..2" -o "$long/out/same.mp4" --dry-run --json)
assert_exit 2 "{name} の無いファイル名には書けない（全区間が同じファイルになる）"

section "W-12 step 5: 既定の loudnorm を出力で明示し、1 回だけ外す（#79）"
out=$(montash -C "$long" render --from 0 --to 1 -o "$long/out/norm.mp4" --preset web-preview \
  --resolution 160x90 --preset-speed ultrafast --verify fast --progress none --json)
assert_exit 0 "render exits 0"
assert_json "$out" '.result.normalize' 'applied' "既定では正規化を掛けたと返す"
assert_json "$out" '.result.loudnorm.passes' '2' "2 パスの loudnorm"
human=$(montash -C "$long" render --from 0 --to 1 -o "$long/out/norm.mp4" --preset web-preview \
  --resolution 160x90 --preset-speed ultrafast --verify fast --progress none --overwrite 2>&1)
case "$human" in
  *"audio: loudnorm I=-14 TP=-1 LRA=11"*) pass "人間向けの出力にも loudnorm の設定が出る" ;;
  *) fail "人間向けの出力に loudnorm が無い" "$human" ;;
esac
out=$(montash -C "$long" render --from 0 --to 1 -o "$long/out/raw.mp4" --preset web-preview \
  --resolution 160x90 --preset-speed ultrafast --verify fast --progress none --no-normalize --json)
assert_exit 0 "render --no-normalize exits 0"
assert_json "$out" '.result.normalize' 'skipped' "この 1 回だけ正規化しない"
assert_json "$out" '.result.loudnorm' 'null' "loudnorm は掛からない"
case "$out" in
  *W_NORMALIZE_SKIPPED*) fail "--no-normalize で W_NORMALIZE_SKIPPED を出さない" ;;
  *) pass "--no-normalize で W_NORMALIZE_SKIPPED を出さない" ;;
esac
enabled=$(bun -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).audio.normalize.enabled)' "$long/project.json")
if [ "$enabled" = "true" ]; then pass "project.json の設定は変わらない"; else fail "project.json の normalize が変わった" "$enabled"; fi
out=$(montash -C "$long" render --from 0 --to 1 -o "$long/out/raw-plan.mp4" --no-normalize --dry-run --json)
assert_json "$out" '.result.normalize' 'skipped' "dry-run でも分かる"

section "W-12 失敗系"
out=$(montash -C "$proj" render --preset nope -o "$proj/out/x.mp4" --dry-run --json)
assert_exit 1 "未知のプリセットは失敗する"
out=$(montash -C "$proj" render batch --preset web-preview -o "$proj/out" --json)
assert_exit 4 "既存の出力は上書きしない（IO エラー）"
assert_json "$out" '.error.code' 'E_OUTPUT_EXISTS' "E_OUTPUT_EXISTS"

finish
