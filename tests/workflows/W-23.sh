#!/usr/bin/env bash
# W-23: 長い録画からハイライト候補を出す（docs/03 W-23、docs/04 §16 `suggest highlights`、docs/13 D-23）。
#
# このコマンドの肝は「候補を出すだけで、タイムラインには触れない」こと。そこを一番厚く見る。
# 書き起こしエンジン（whisper.cpp）は重い外部依存なので **本物は呼ばない**:
#   - 主の経路は `--no-transcribe`（ffmpeg の silencedetect だけ）で常に検証する
#   - 書き起こしを使う経路は W-22 と同じ疑似エンジン（このスクリプトが作る sh）で検証する
# 後半は長尺素材のカット点探し（#81）: assets sheet（コンタクトシート）と suggest cuts（無音 + 場面転換）
source "$(dirname "$0")/lib.sh"

root=$(tmp_project_dir)
proj="$root/project"

# 14 秒鳴って 6 秒無音、を 3 回。話のまとまりが機械的に見つかるはずの素材
src="$root/meeting.mp4"
ffmpeg_bin="${MONTASH_FFMPEG:-$(command -v ffmpeg || true)}"
if [ -z "$ffmpeg_bin" ] && [ -x "$HOME/.local/share/montash/ffmpeg/bin/ffmpeg" ]; then
  ffmpeg_bin="$HOME/.local/share/montash/ffmpeg/bin/ffmpeg"
fi
if [ -z "$ffmpeg_bin" ]; then
  skip "ffmpeg が無いので W-23 を飛ばす"
  finish
fi
"$ffmpeg_bin" -hide_banner -loglevel error -nostats -y \
  -f lavfi -i "testsrc2=s=320x180:r=30:d=60" \
  -f lavfi -i "aevalsrc=sin(2*PI*440*t)*between(mod(t\,20)\,0\,14):s=48000:d=60" \
  -c:v libx264 -preset ultrafast -pix_fmt yuv420p -c:a aac -b:a 96k -ac 2 -ar 48000 \
  -t 60 -movflags +faststart "$src" || { fail "テスト素材を作れなかった"; finish; }

montash init "$proj" --fps 30 --resolution 320x180 --json >/dev/null || exit 1
montash -C "$proj" import "$src" --id rec --json >/dev/null || exit 1

section "W-23 step 1: 候補を出す（書き起こしエンジン無しでも出せる）"
out=$(montash -C "$proj" suggest highlights --asset rec --no-transcribe --min-length 10 --json)
assert_exit 0 "suggest highlights が成功する"
assert_json "$out" '.ok' 'true' "ok: true"
count=$(json_get "$out" '.result.candidates | length')
if [ "${count:-0}" -ge 2 ]; then
  pass "無音区間から候補が 2 本以上出る（${count}）"
else
  fail "無音区間から候補が 2 本以上出る" "actual: $count"
fi
assert_json "$out" '.result.signals.transcript' 'false' "書き起こしは使っていない"
assert_json "$out" '.result.signals.silence' 'true' "無音区間は使っている"
assert_json "$out" '.result.transcript' 'null' "エンジンは呼ばれていない"

section "W-23: 候補には根拠と、そのまま打てる clip add が付く"
assert_json "$out" '.result.candidates[0].evidence.lead_silence_s | type' 'number' "直前の間の長さが載る"
assert_json "$out" '.result.candidates[0].evidence.trail_silence_s | type' 'number' "直後の間の長さが載る"
assert_json "$out" '.result.candidates[0].speech_ratio | type' 'number' "発話の割合が載る"
assert_json "$out" '.result.candidates[0].start_f | type' 'number' "フレームでも返す（§1.3a）"
case "$(json_get "$out" '.result.candidates[0].start_tc')" in
  *00:00:*) pass "タイムコードでも返す" ;;
  *) fail "タイムコードでも返す" "actual: $(json_get "$out" '.result.candidates[0].start_tc')" ;;
esac
cmd=$(json_get "$out" '.result.candidates[0].command' | tr -d '"')
case "$cmd" in
  "montash clip add --asset rec --in "*) pass "候補ごとに clip add が添えられる" ;;
  *) fail "候補ごとに clip add が添えられる" "actual: $cmd" ;;
esac

section "W-23 完了条件: タイムラインは変わっていない（決めるのは人）"
assert_json "$out" '.result.applied' 'false' "result.applied は false"
assert_json "$out" '.changes' 'null' "changes を返さない（読み取り系）"
assert_json "$out" '.op' 'null' "op を作らない"
clips=$(montash -C "$proj" clip list --json)
assert_json "$clips" '.result.clips | length' '0' "クリップは 1 本も増えていない"

section "W-23 step 2-3: 人が選んだ候補だけを置く"
in_tc=$(json_get "$out" '.result.candidates[0].start_tc' | tr -d '"')
out_tc=$(json_get "$out" '.result.candidates[0].end_tc' | tr -d '"')
placed=$(montash -C "$proj" clip add --asset rec --in "$in_tc" --out "$out_tc" --json)
assert_exit 0 "候補の時刻をそのまま clip add に渡せる"
clips=$(montash -C "$proj" clip list --json)
assert_json "$clips" '.result.clips | length' '2' "映像と音声が 1 本ずつ置かれる"

section "W-23: --max は枠を決めるだけで、枠外の候補も消えない"
out=$(montash -C "$proj" suggest highlights --asset rec --no-transcribe --min-length 10 --max 20 --json)
assert_exit 0 "--max 付きで成功する"
total=$(json_get "$out" '.result.selected_duration_s')
selected=$(json_get "$out" '.result.selected_count')
listed=$(json_get "$out" '.result.candidates | length')
if [ "$(printf '%.0f' "${total:-999}")" -le 20 ]; then
  pass "選ばれた合計が枠に収まる（${total}s）"
else
  fail "選ばれた合計が枠に収まる" "actual: $total"
fi
if [ "${listed:-0}" -gt "${selected:-0}" ]; then
  pass "枠に入らなかった候補もリストに残る（${selected}/${listed}）"
else
  fail "枠に入らなかった候補もリストに残る" "selected=$selected listed=$listed"
fi

section "W-23: --count は本数を絞る"
out=$(montash -C "$proj" suggest highlights --asset rec --no-transcribe --min-length 10 --count 1 --json)
assert_json "$out" '.result.selected_count' '1' "1 本だけ選ばれる"

section "W-23 失敗: 知らない素材"
out=$(montash -C "$proj" suggest highlights --asset nope --no-transcribe --json)
assert_exit 1 "存在しない素材は exit 1（E_ASSET_NOT_FOUND の既定）"
assert_json "$out" '.error.code' 'E_ASSET_NOT_FOUND' "E_ASSET_NOT_FOUND が返る"

section "W-23 失敗: 書き起こしを使うのにエンジンが無い（E_TRANSCRIBER_NOT_FOUND）"
out=$(montash -C "$proj" suggest highlights --asset rec --engine-path "$root/does-not-exist" --json)
assert_exit 3 "外部依存の不足なので exit 3"
assert_json "$out" '.error.code' 'E_TRANSCRIBER_NOT_FOUND' "E_TRANSCRIBER_NOT_FOUND が返る"

section "W-23 step 1（書き起こしあり）: 疑似エンジンで lead / keywords まで出す"
# 本物の whisper は重い外部依存なので E2E では呼ばない。W-22 と同じく --output-file に JSON を書くだけの sh を使う
engine="$root/fake-whisper"
cat > "$engine" <<'ENGINE'
#!/usr/bin/env bash
prefix=""
while [ $# -gt 0 ]; do
  case "$1" in
    --output-file) prefix="$2"; shift 2 ;;
    *) shift ;;
  esac
done
cat > "$prefix.json" <<'JSON'
{"transcription":[
 {"offsets":{"from":0,"to":13000},"text":"山笠","tokens":[
  {"text":"[_BEG_]","offsets":{"from":0,"to":0}},
  {"text":"今日は山笠の話をします。山笠は毎日走ります。山笠の準備があります。","offsets":{"from":0,"to":13000}}]},
 {"offsets":{"from":20000,"to":33000},"text":"決算","tokens":[
  {"text":"では決算の話に移ります。決算の資料を確認しました。決算の締めは来月です。","offsets":{"from":20000,"to":33000}}]},
 {"offsets":{"from":40000,"to":53000},"text":"採用","tokens":[
  {"text":"続いて採用のお知らせです。採用の面接が来週あります。採用の広報も進めます。","offsets":{"from":40000,"to":53000}}]}
]}
JSON
ENGINE
chmod +x "$engine"
model="$root/ggml-fake.bin"
: > "$model"

out=$(montash -C "$proj" suggest highlights --asset rec --engine-path "$engine" --model "$model" \
  --min-length 10 --lang ja --json)
assert_exit 0 "疑似エンジンで成功する"
assert_json "$out" '.result.signals.transcript' 'true' "書き起こしを使った"
assert_json "$out" '.result.candidates | length' '3' "話題ごとに 3 本に割れる"
assert_json "$out" '.result.candidates[0].lead' '"今日は山笠の話をします。"' "lead は先頭の文そのもの（要約しない）"
case "$(json_get "$out" '.result.candidates[0].keywords | join(",")')" in
  *山笠*) pass "keywords にその区間の語が出る" ;;
  *) fail "keywords にその区間の語が出る" "actual: $(json_get "$out" '.result.candidates[0].keywords')" ;;
esac
assert_json "$out" '.result.candidates[1].evidence.cue' '"では"' "切り出しの語が根拠に載る"
assert_json "$out" '.result.candidates[2].evidence.cue' '"続いて"' "切り出しの語が根拠に載る（2 つめ）"
if [ "$(printf '%.1f' "$(json_get "$out" '.result.candidates[1].evidence.lexical_shift')")" != "0.0" ]; then
  pass "語彙の移り変わりが根拠に載る"
else
  fail "語彙の移り変わりが根拠に載る"
fi

section "W-23: --dry-run は何も走らせない"
out=$(montash -C "$proj" suggest highlights --asset rec --engine-path "$engine" --model "$model" --dry-run --json)
assert_exit 0 "--dry-run が通る"
assert_json "$out" '.result.dry_run' 'true' "計画だけを返す"

section "W-23 カット点探し: assets sheet / suggest cuts（#81）"
croot=$(tmp_project_dir)
ff="${MONTASH_FFMPEG:-ffmpeg}"
# 12 秒: 0〜6 秒は赤、6〜12 秒は青（6 秒で場面転換）。音は 0〜4 秒と 7〜12 秒に鳴り、4〜7 秒は無音
"$ff" -nostdin -v error -y \
  -f lavfi -i "color=c=red:s=320x180:r=30:d=6" -f lavfi -i "color=c=blue:s=320x180:r=30:d=6" \
  -f lavfi -i "sine=f=440:r=48000:d=12,volume='if(between(t,4,7),0,1)':eval=frame" \
  -filter_complex "[0:v][1:v]concat=n=2:v=1:a=0[v]" -map "[v]" -map 2:a \
  -c:v libx264 -g 30 -pix_fmt yuv420p -c:a aac -shortest "$croot/event.mp4"
cproj="$croot/p"
montash init "$cproj" --match "$croot/event.mp4" --json >/dev/null
montash -C "$cproj" import "$croot/event.mp4" --id ev --json >/dev/null
assert_exit 0 "import exits 0"
head_before=$(montash -C "$cproj" log --json | head -c 200)

out=$(montash -C "$cproj" assets sheet ev --every 2 --cols 3 -o "$croot/sheet.jpg" --json)
assert_exit 0 "assets sheet exits 0"
assert_file_exists "$croot/sheet.jpg" "一覧画像を書く"
assert_json "$out" '.result.rows' '2' "6 コマを 3 列で 2 行"
assert_json "$out" '.result.tiles[4].time_s' '8' "5 枚目は 8 秒"
assert_json "$out" '.result.tiles[4].row' '1' "5 枚目は 2 行目"
assert_json "$out" '.result.tiles[4].col' '1' "5 枚目は 2 列目"
assert_json "$out" '.result.tiles[4].label' '0:00:08' "時刻のラベル"
out=$(montash -C "$cproj" assets sheet ev --from 5 --to 7 --every 0.5 --cols 4 -o "$croot/near.jpg" --json)
assert_json "$out" '.result.tiles[1].label' '0:00:05.5' "1 秒未満の間隔は小数でラベルする"
out=$(montash -C "$cproj" assets sheet ev -o "$croot/sheet.jpg" --json)
assert_exit 4 "既存の画像は --overwrite なしでは上書きしない"

out=$(montash -C "$cproj" suggest cuts --asset ev --min-silence 2 --scene 0.3 --json)
assert_exit 0 "suggest cuts exits 0"
assert_json "$out" '.result.candidates[0].reasons' '["silence","scene"]' "無音と場面転換が重なる位置が候補になる"
t=$(json_get "$out" '.result.candidates[0].time_s')
case "$t" in
  6.9*|7|7.0*) pass "候補の時刻は話し始め（無音の終わり、7 秒付近）: $t" ;;
  *) fail "候補の時刻が 7 秒付近でない" "time_s: $t" ;;
esac
from=$(json_get "$out" '.result.candidates[0].silence.from')
case "$from" in
  3.9*|4|4.0*) pass "無音の始まり（4 秒付近）も返す: $from" ;;
  *) fail "無音の始まりが 4 秒付近でない" "silence.from: $from" ;;
esac
case "$(json_get "$out" '.result.candidates[0].look')" in
  *"assets sheet ev --from"*) pass "前後を見る assets sheet のコマンドを添える" ;;
  *) fail "assets sheet のコマンドが無い" ;;
esac
head_after=$(montash -C "$cproj" log --json | head -c 200)
if [ "$head_before" = "$head_after" ]; then pass "assets sheet / suggest cuts は履歴を作らない"; else fail "履歴が増えた"; fi
out=$(montash -C "$cproj" suggest cuts --asset nope --json)
assert_exit 1 "存在しない素材は E_ASSET_NOT_FOUND"

finish
