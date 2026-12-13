#!/usr/bin/env bash
# W-01. 環境確認とプロジェクト作成（docs/03-workflows.md）
#   1. montash doctor --json            → ok
#   3. montash init <dir> --fps 29.97   → project.json / .montash/ids.json、fps は 30000/1001
#   4. montash project show --json      → 設定が返り duration_f == 0
#   失敗と対処: 再 init は E_PROJECT_EXISTS（exit 1）、--force で成功。validate は ok。
#   素材に合わせる: init --match <file>（fps・解像度を素材から）、import で W_FPS_MISMATCH（#82）
source "$(dirname "$0")/lib.sh"

section "W-01 step 1: doctor"
out=$(montash doctor --json)
assert_exit 0 "doctor exits 0"
assert_json "$out" '.ok' 'true' "doctor --json .ok == true"
assert_json "$out" '.result.ffmpeg.found' 'true' "ffmpeg found"

section "W-01 step 3: init"
root=$(tmp_project_dir)
proj="$root/tmp"
out=$(montash init "$proj" --fps 29.97 --resolution 1920x1080 --sample-rate 48000 --json)
assert_exit 0 "init exits 0"
assert_json "$out" '.ok' 'true' "init ok"
assert_json "$out" '.result.settings.fps' '{"num":30000,"den":1001}' "29.97 is stored as 30000/1001"
assert_json "$out" '.result.settings.fps_label' '29.97' "fps label"
assert_json "$out" '.result.settings.resolution' '{"width":1920,"height":1080}' "resolution"
assert_json "$out" '.result.settings.sample_rate' '48000' "sample rate"
assert_json "$out" '.result.settings.default_image_duration_f' '150' "default image duration = 5 s @ 29.97"
assert_json "$out" '.result.tracks' '[{"id":"V1","kind":"video"},{"id":"A1","kind":"audio"}]' "default tracks V1 / A1"
assert_file_exists "$proj/project.json"
assert_dir_exists "$proj/.montash"
assert_file_exists "$proj/.montash/ids.json"
assert_file_exists "$proj/.gitignore"
assert_dir_exists "$proj/assets"
assert_dir_exists "$proj/out"
assert_json "$(cat "$proj/project.json")" '.schema_version' '3' "project.json schema_version == 3"
assert_json "$(cat "$proj/.montash/ids.json")" '.counters.c' '1' "ids.json counters start at 1"

section "W-01 step 4: project show"
out=$(montash -C "$proj" project show --json)
assert_exit 0 "project show exits 0"
assert_json "$out" '.ok' 'true' "project show ok"
assert_json "$out" '.result.settings.fps' '{"num":30000,"den":1001}' "project show fps"
assert_json "$out" '.result.duration_f' '0' "empty timeline duration_f == 0"
assert_json "$out" '.result.track_count' '2' "track_count == 2"
assert_json "$out" '.result.asset_count' '0' "asset_count == 0"
assert_json "$out" '.timeline.duration_tc' '00:00:00.000' "timeline tc"

# カレントディレクトリからの上方向探索でも見つかる
out=$(cd "$proj" && montash project show --json)
assert_json "$out" '.result.name' 'tmp' "project show from inside the directory"

section "W-01 failure: init again"
out=$(montash init "$proj" --json)
assert_exit 1 "re-init exits 1"
assert_json "$out" '.ok' 'false' "re-init not ok"
assert_json "$out" '.error.code' 'E_PROJECT_EXISTS' "re-init → E_PROJECT_EXISTS"

section "W-01 failure: init --force"
out=$(montash init "$proj" --fps 30 --force --json)
assert_exit 0 "init --force exits 0"
assert_json "$out" '.result.settings.fps' '{"num":30,"den":1}' "forced init applies new fps"
assert_json "$out" '.result.forced' 'true' "forced flag"

section "validate"
out=$(montash -C "$proj" validate --json)
assert_exit 0 "validate exits 0"
assert_json "$out" '.result.ok' 'true' "validate ok"
assert_json "$out" '.result.errors' '[]' "no errors"

section "project set"
out=$(montash -C "$proj" project set name summer-trip --json)
assert_exit 0 "project set name exits 0"
assert_json "$out" '.result.after' 'summer-trip' "name changed"
out=$(montash -C "$proj" project set fps 30 --json)
assert_exit 1 "project set fps exits 1 (not implemented)"
assert_json "$out" '.error.code' 'E_NOT_IMPLEMENTED' "project set fps → E_NOT_IMPLEMENTED"

section "W-01 step 5: 素材に合わせてプロジェクトを作る（init --match。#82）"
mroot=$(tmp_project_dir)
ff="${MONTASH_FFMPEG:-ffmpeg}"
# 59.94fps・奇数サイズ（321x181。testsrc2 は偶数に丸めるので testsrc）・90 度回転の素材
"$ff" -nostdin -v error -y -f lavfi -i "testsrc2=s=320x180:r=60000/1001:d=1" -c:v libx264 -pix_fmt yuv420p "$mroot/r5994.mp4"
"$ff" -nostdin -v error -y -f lavfi -i "testsrc=s=321x181:r=25:d=1" -c:v libx264 -pix_fmt yuv444p "$mroot/odd.mp4"
"$ff" -nostdin -v error -y -display_rotation 90 -i "$mroot/r5994.mp4" -c copy "$mroot/rotated.mp4"
out=$(montash init "$mroot/p1" --match "$mroot/r5994.mp4" --json)
assert_exit 0 "init --match exits 0"
assert_json "$out" '.result.settings.fps' '{"num":60000,"den":1001}' "59.94fps は 60000/1001 のまま"
assert_json "$out" '.result.settings.resolution' '{"width":320,"height":180}' "解像度も素材から"
assert_json "$out" '.result.matched.fps' '{"num":60000,"den":1001}' "どの素材に合わせたかを返す"
out=$(montash init "$mroot/p2" --match "$mroot/r5994.mp4" --fps 30 --json)
assert_json "$out" '.result.settings.fps' '{"num":30,"den":1}' "--fps は --match より優先"
assert_json "$out" '.result.settings.resolution' '{"width":320,"height":180}' "解像度は素材のまま"
out=$(montash init "$mroot/p3" --match "$mroot/odd.mp4" --json)
assert_exit 0 "奇数サイズの素材でも作れる"
assert_json "$out" '.result.settings.resolution' '{"width":322,"height":182}' "奇数の辺は偶数に切り上げる"
assert_json "$out" '.warnings[0].code' 'W_RESOLUTION_ROUNDED' "丸めたことを警告する"
out=$(montash init "$mroot/p4" --match "$mroot/rotated.mp4" --json)
assert_json "$out" '.result.settings.resolution' '{"width":180,"height":320}' "回転付きの素材は縦横を入れ替える"
out=$(montash init "$mroot/p5" --match "$mroot/r5994.mp4" --template youtube-1080p30 --json)
assert_exit 2 "--template と --match は併用できない"
out=$(montash init "$mroot/p6" --match "$MONTASH_REPO/tests/fixtures/tone.wav" --json)
assert_exit 2 "音声ファイルには合わせられない"

section "W-01 step 6: fps の違う素材を取り込むと警告（W_FPS_MISMATCH。#82）"
out=$(montash -C "$mroot/p1" import "$mroot/odd.mp4" --id odd --json)
assert_exit 0 "import exits 0"
case "$out" in
  *'"W_FPS_MISMATCH"'*) pass "25fps の素材を 59.94fps のプロジェクトに入れると W_FPS_MISMATCH" ;;
  *) fail "W_FPS_MISMATCH が出ない" "${out:0:300}" ;;
esac
out=$(montash -C "$mroot/p1" import "$mroot/r5994.mp4" --id same --json)
case "$out" in
  *'"W_FPS_MISMATCH"'*) fail "同じ fps の素材で W_FPS_MISMATCH が出た" ;;
  *) pass "同じ fps の素材では警告しない" ;;
esac
out=$(montash -C "$mroot/p1" assets list --json)
assert_json "$out" '.result.assets[0].fps_mismatch' 'true' "assets list でも fps の違いが分かる"
assert_json "$out" '.result.assets[1].fps_mismatch' 'false' "同じ fps は false"

finish
