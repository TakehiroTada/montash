# 07. 編集操作 → ffmpeg マッピング

`project.json` のタイムラインを ffmpeg コマンドに変換する規則。`montash render` と `montash preview build` が共通のグラフビルダーを使い、出力設定だけが異なる。

## 1. 基本方針

1. **1 タイムライン = 1 つの `ffmpeg -filter_complex`** を基本とする（中間ファイル無し、品質劣化無し）。プレビューだけはセグメント分割する（§11）。
2. 入力はクリップごとに `-ss/-to` 付き `-i` を分ける方式を **既定** とし、入力数が上限（既定 64）を超えるときのみ 1 アセット 1 入力 + `split` にフォールバック。
3. **時間は可能な限りフレーム数・サンプル数で ffmpeg に渡す**（05 章 §2）。秒で渡さざるを得ない箇所（`-ss`、`xfade=offset`、ASS の時刻）は有理数から変換し、誤差の上限を明記する。
4. 映像はトラックごとに **連結（concat / xfade）→ トラック間を overlay** で合成。音声はクリップごとに `adelay`（サンプル）で位置決めして `amix`。
5. テキスト・字幕は **ASS を生成して libass（`subtitles` フィルタ）で焼く**（§6）。`drawtext` は libass 無しビルド向けのフォールバック。
6. プレビューは映像をセグメントキャッシュ、音声はタイムライン全体を毎回 1 パスで生成し、最後に mux する（§11）。

### 記法

`F = settings.fps`（`num/den`）、`SR = settings.sample_rate`。
`sec(f) = f * den / num` を小数 6 桁で書式化（例: `sec(375) @29.97 = 12.512500`）。
`smp(f) = round(f * den * SR / num)`。

## 2. 入力段

| 状態 | ffmpeg |
|------|--------|
| クリップ `c`（asset A, in_f, out_f） | render（と loudnorm の測定）では、in 点の 1 秒手前 `from = in_f - ceil(fps)` まで入力シークする: `-ss {sec(from) + video.start_s - start_time_s} -i A`（`-accurate_seek` 既定）。シーク後の 0 は元の時間軸の `from` フレーム目なので、`setpts=PTS+{sec(from)}/TB, fps={num}/{den}, trim=start_pts={in_f}:end_pts={out_f}`（fps の出力はタイムベース 1/fps なので pts = フレーム番号）。音声も同様に `from_smp = start_smp - SR` まで `-ss` し、`atrim=start_sample` を `from_smp` だけ詰める。`from <= 0` のクリップ、ストリームごとの `start_s` を持たない（#75 以前に import した）アセット、プロキシを読む preview はシークせず、`setpts=PTS-STARTPTS, fps=…, trim=start_frame={in_f}:end_frame={out_f}` で先頭から読む。どちらでも出力のフレーム・サンプルは同じ（tests/unit/ffmpeg/input-seek.test.ts） |
| `speed != 1` | 入力は `in..out` そのまま、`setpts=PTS/{speed}` → `fps=` → `trim=end_frame={duration_f}`。音声は `atempo`（0.5〜100 の範囲外は多段）または `asetrate` |
| 画像アセット | `-loop 1 -framerate {num}/{den} -t {sec(duration_f)} -i img.png` → `trim=end_frame={duration_f}` |
| `loop: true`（音声 BGM） | `-stream_loop -1 -i bgm.mp3` + `atrim=end_sample={smp(duration_f)}` |
| generator color | `color=c={color}:s={W}x{H}:r={num}/{den}:d={sec(duration_f)}` → `trim=end_frame` / 音声 `anullsrc=r={SR}:cl=stereo` → `atrim=end_sample` |
| プロキシ入力（preview） | パスを `derived.proxy.path` に置き換え。プロキシは同じ fps・`start_time=0` で生成しているので in/out は同じ |

`-ss` の秒はマイクロ秒精度。シーク位置は in 点より 1 秒手前なので、デコーダのプリロールや `fps=` の丸めの影響は in 点に届かず、出力フレーム列は先頭から読んだときと同じになる。

## 3. クリップ単位の正規化（映像）

すべての映像クリップを **タイムライン解像度・fps・pix_fmt** に揃えてから連結する（`concat`/`xfade` の要件）。

```
[i:v] fps={num}/{den}:round=near,
      scale={W}:{H}:force_original_aspect_ratio=decrease:flags=bicubic,
      pad={W}:{H}:(ow-iw)/2:(oh-ih)/2:color={background},
      setsar=1,
      format=yuv420p,
      [+ 任意: crop, eq, lut3d, hflip/vflip, rotate]
      [+ setpts=PTS/{speed}, fps={num}/{den}]                    ← speed != 1 のときのみ
      trim=start_frame=0:end_frame={duration_f}, setpts=PTS-STARTPTS,
      [+ fade=t=in:s=0:n={fade.in_f}:color={color}]
      [+ fade=t=out:s={duration_f - fade.out_f}:n={fade.out_f}:color={color}]
[vN]
```

| 操作 | フィルタ |
|------|----------|
| クロップ | `crop={w}:{h}:{x}:{y}`（scale の前。`%` は W/H から px に解決） |
| 色調整 | `eq=brightness={b}:contrast={c}:saturation={s}:gamma={g}` |
| LUT | `lut3d=file={path}` |
| 反転／回転 | `hflip`, `vflip`, `transpose=1`、任意角は `rotate={rad}:c=black` |
| 不透明度 | `format=yuva420p,colorchannelmixer=aa={opacity}`（overlay トラックで使用） |
| フェード | `fade=t=in|out:s={start_frame}:n={nb_frames}`（**フレーム指定**。`st/d` の秒指定は使わない） |
| ホールド（hold generator） | 前クリップ最終フレームを `trim=start_frame={n-1}:end_frame={n},loop=loop=-1:size=1:start=0,trim=end_frame={duration_f}` |

## 3a. クリップのエフェクト（レジストリ）

クリップの `effects[]` は **エフェクトレジストリ**（`src/registry/effects.ts`）を通してフィルタ片へ展開する。エフェクトは **ピクセルを触らず、`params` から ffmpeg のフィルタ片を返す純関数**（`build()`）として定義する（docs/14、docs/13 D-15）。

**挿入位置**（`normalizeVideoClip`）:

```
setpts → fps → trim → settb → crop → scale/pad → setsar
  → 色補正（組み込みエフェクト color）
  → effects[]（配列順）          ← ここ
  → format → colorchannelmixer → speed → trim → fade
```

音声は `normalizeAudioClip` の `volume=…dB` のあと、`afade` の前（§8a）。

| 供給元 | 登録のしかた |
|--------|--------------|
| `builtin` | `src/registry/effects.ts` の `BUILTIN_*_EFFECTS`。**組み込みも外部と同じ契約で書く** |
| `project` | `project.effects` の宣言（Phase 1） |
| `plugin` | プラグインローダが `registerEffect(spec, "plugin")` を呼ぶ（Phase 2） |

**組み込みエフェクト**

| 名前 | 対象 | パラメータ（既定） | ffmpeg | 要求（`requires`） | 要件 |
|------|------|--------------------|--------|--------------------|------|
| `color` | video | `brightness` / `contrast` / `saturation` / `gamma` | `eq=brightness=…:contrast=…:saturation=…:gamma=…` | `eq` | F-FX-4 |
| `blur` | video | `sigma`（4、0〜128）、`steps`（1、1〜6） | `gblur=sigma={sigma}[:steps={steps}]` | `gblur` | F-FX-7 |
| `mosaic` | video | `size`（16、2〜256）、`mode`（`avg` / `min` / `max`） | `pixelize=w={size}:h={size}:mode={mode}` | `pixelize` | F-FX-7 |
| `lut3d` | video | `file`（**必須**）、`interp`（`nearest` / `trilinear` / `tetrahedral` / `pyramid` / `prism`） | `lut3d=file='{file}'[:interp={interp}]` | `lut3d` | F-FX-4 |
| `flip` | video | `direction`（`horizontal` / `vertical` / `both`） | `hflip` / `vflip` / `hflip,vflip` | `hflip`, `vflip` | F-FX-3 |
| `rotate` | video | `angle`（**必須**。`"90"` / `"180"` / `"270"` の文字列）、`fit`（true） | 下記 | `transpose`, `hflip`, `vflip` | F-FX-3 |
| `denoise` | audio | `amount`（12、0.01〜97 dB）、`floor`（-50、-80〜-20 dB）、`highpass`（80、0〜300 Hz。0 で無効） | `[highpass=f={highpass},]afftdn=nr={amount}:nf={floor}:nt=w` | `afftdn`, `highpass` | F-FX-7 |
| `eq` | audio | `highpass`、`lowpass`、`frequency` + `gain`（対）、`width`（1、Q 値） | `highpass=f=…` / `lowpass=f=…` / `equalizer=f=…:t=q:w=…:g=…` | `highpass`, `lowpass`, `equalizer` | F-FX-7 |
| `compress` | audio | `threshold`（-18、-60〜0 dB）、`ratio`（3、1〜20）、`attack`（20ms）、`release`（250ms）、`makeup`（0、0〜36 dB） | `acompressor=threshold={10^(th/20)}:ratio=…:attack=…:release=…:makeup={10^(mk/20)}` | `acompressor` | F-FX-7 |

- `color` は `clip.video.color` の実体。指定されたキーだけを固定順に並べる（何も指定が無ければフィルタを足さない）。
- `blur` は `sigma=0` のときフィルタを足さない。`steps` は 1 以外のときだけ出す。
- `mosaic` が `scale` の縮小→拡大ではなく `pixelize` を使うのは、**エフェクトがフレームの大きさを変えてはいけない**から（挿入位置が `scale`/`pad` の後ろなので、大きさが変わると `concat` / `xfade` / overlay が壊れる）。`scale=iw/n:ih/n` → `scale=iw*n:ih*n` の往復は n で割り切れないと元に戻らず、`build()` は純関数なので戻す先（`fit` か `native` か）を知りようがない。代償として **FFmpeg 5.1 以降**が要る（`MIN_FFMPEG` は 4.4）が、不足は `requires` の宣言で `doctor` が名指しで報告する。
- `rotate` の **90 / 270 は幅と高さが入れ替わる**。挿入位置が `scale`/`pad` の後ろなので、`transpose` だけを流すと `concat`（全入力が同じ大きさ・同じ SAR であることを要求する）が ffmpeg 側の分かりにくいエラーで落ちる。そのため既定（`fit: true`）では回転のあとに**タイムライン解像度へ戻す**:

  ```
  transpose=1                                                      # 90（270 は transpose=2）
  scale={W}:{H}:force_original_aspect_ratio=decrease:flags=bicubic
  pad={W}:{H}:(ow-iw)/2:(oh-ih)/2
  setsar=1        # force_original_aspect_ratio は DAR 維持のため SAR を動かす（実測 405:406）。戻さないと concat が拒否する
  ```

  180 は大きさが変わらないので `hflip,vflip` だけ（`transpose` 2 回より安い）。overlay の `native` クリップは戻す先がタイムライン解像度ではないので `fit: false` を指定して回転だけを掛ける。余白の色は `pad` の既定（黒）で、`settings.background` を変えている場合だけ色が食い違う。
- **音声の 3 種**（`denoise` / `eq` / `compress`）は `normalizeAudioClip` の `volume=…dB` のあと・`afade` の前に入る（§8a）。映像とはレジストリが別なので、音声の `eq`（トーン調整）と映像の `color` が使う ffmpeg の `eq` フィルタは別物。
- `denoise` が `arnndn` ではなく `afftdn` なのは、**`arnndn` が学習済みモデルファイル（`.rnnn`）を必須にする**から。ffmpeg にも montash にも同梱されず、既定値を決められない必須パラメータを持つ組み込みは「追加した瞬間に動く」という前提を壊す（モデルを持っている人はプラグインで足せる）。`anlmdn` はモデル不要だが桁違いに重く、`s` / `p` / `r` に物理単位が無くて実用的な既定を決めにくい。`afftdn` は **nr / nf が dB という測れる単位**で、実測でも無音部のノイズフロアが **-64.9dB → -74.3dB（9.4dB 低減）**（`amount` 10 / `floor` -50 / `highpass` 80）。`nt=w`（白色雑音）は固定 — `vinyl` / `shellac` はレコード修復用、`custom` は帯域テーブルが別に要る。
- `eq` は `color` と同じ「**指定されたものだけを出す**」規則（既定値を持たず、何も指定が無ければフィルタを 1 つも足さない）。トーン調整に万人向けの既定カーブは無いため。`frequency` と `gain` は**対**で意味を持つので、片方だけの指定は黙って無視せず `E_USAGE`。`lowpass` の上限はサンプルレート次第でナイキスト周波数を超え得るが、超過分は ffmpeg 側でクリップされるだけなので弾かない（弾くと「48k では通るが 44.1k では落ちる」プロジェクトができてしまう）。
- `compress` の `threshold` / `makeup` は **dB で受けて線形振幅（`10^(dB/20)`）に直して渡す**（ffmpeg の `acompressor` がその単位。§8.3 の `sidechaincompress` と同じ事情）。montash の音量表現は全て dB なので単位を揃える。パラメータの範囲は**そのまま ffmpeg の受け付ける範囲に収まる**ように決めてあるので丸めは要らない（-60dB → 0.001 ≧ 0.000976563、0dB → 1、makeup 36dB → 63.1 ≦ 64）。
- **`deesser`（歯擦音の抑制）は入れない。** ffmpeg にフィルタ自体はあるが、`i` / `m` / `f` がいずれも 0〜1 の無次元量で、`f` は「元の周波数成分をどれだけ残すか」であって**カットする帯域（Hz）を指定できない** — 歯擦音の 5〜8kHz を狙うという de-esser の本質が表現できない。`i` の既定は 0（= 何もしない）で、耳で合わせる以外に再現可能な既定の決め方が無い。帯域を決め打ちで下げるなら `eq` の狭い負ゲイン（例 `--frequency 7000 --gain -6 --width 4`）で足りる。本物の分割帯域 de-esser は `asplit` + 側鎖が要るが、**`build()` が返すのは 1 本の線形チェーン**なので分岐するグラフは表現できない（作るならレジストリ契約の拡張が先）。
- `clip.video.lut`（クリップ直下の LUT フィールド）は**引き続き未対応**（`E_NOT_IMPLEMENTED`）。LUT は `effects[]` の `lut3d` を使う。
- エフェクトが宣言した `requires`（必要な ffmpeg フィルタ）は `registry/requirements.ts` 経由で `doctor` の検査対象に合成される。
- 未登録の種別は `E_PLUGIN_MISSING`（「未実装」ではなく**プラグイン不足**として扱う）。
- キーフレーム（`keyframes`）は `E_NOT_IMPLEMENTED`（F-FX-8）。
- **解析つきエフェクト（Level C）** は、レンダー前に `ffmpeg/effect-analysis.ts` が測定パスを走らせ、結果を `GraphOptions.effectAnalyses` として注入する（ducking / loudnorm と同じ形）。`graph/` は純関数のまま。
- **`preview` のセグメントキャッシュは `filterComplex` 由来の指紋なので、エフェクトの増減・パラメータ変更で自動的に無効化される。** 外部ファイル（LUT 等）は `filterComplex` に**パスしか出ない**ので、`EffectSpec.externalFiles(params)` で参照先を申告する（純関数。組み込みでは `lut3d` が唯一の該当）。申告されたファイルは `ffmpeg/effect-files.ts` が stat し、mtime / size を指紋に混ぜる（§11.1、docs/13 D-19）。**申告しないエフェクトの指紋は従来どおり。**

## 3b. ジェネレータ（レジストリ）

生成クリップ（docs/05 §6.4）の `generator` は **ジェネレータレジストリ**（`src/registry/generators.ts`）を通す。エフェクトと同じく **組み込みも外部プラグインとまったく同じ契約**（`defineGenerator`）で書く。

| 名前 | 供給元 | ffmpeg | 状態 |
|------|--------|--------|------|
| `color` | `builtin` | §2 の `color=c={color}:s={W}x{H}:r={num}/{den}` → `trim=end_frame` | フィルタグラフ側は未実装（`E_NOT_IMPLEMENTED`。docs/09 M3） |
| `hold` | `builtin` | §3 の `trim=start_frame={n-1}:end_frame={n},loop=loop=-1:size=1:start=0,trim=end_frame={duration_f}` | 同上 |

- 未登録の `generator` は `E_PLUGIN_MISSING`（「未実装」ではなく**プラグイン不足**）。**読み込み・保存は通り、レンダー時にだけ**止まる（docs/05 §6.4、F-EXT-4）。
- `params` の必須・範囲の検査は `defineGenerator().validate()` フック（純関数）が持ち、`validate` コマンドから呼ばれる。`core/validate.ts` に種別名を直書きしないので、プラグインのジェネレータも同じ経路で検査される。
- 組み込み 2 種は現状 `requires` を宣言しない。フィルタグラフ側が未実装で、`color` / `loop` フィルタが無くても今できることは減らないため（宣言はレンダーを実装する PR で足す）。`registerGenerator()` の仕組み自体は通っていて、プラグインが宣言すればそのまま `doctor` の検査対象になる。

## 4. トラック内の連結（映像）

### 4.1 トランジション無し（隣接）

```
[v1][v2][v3]concat=n=3:v=1:a=0[V1]
```

ギャップは `settings.background` の `color` ソースを同じフレーム数で挿入して連結。全クリップが同一 fps・解像度・pix_fmt・SAR なので `concat` は厳密にフレーム数の和になる。

### 4.2 トランジション有り（`xfade`）

`concat` と `xfade` は混在できないため、トラック内は **左から順に `xfade` を畳み込む**：

```
[v1][v2]xfade=transition={type}:duration={sec(d_f)}:offset={sec(len1_f - d_f)}[x1];
[x1][v3]xfade=transition={type2}:duration={sec(d2_f)}:offset={sec(len1_f + len2_f - d_f - d2_f)}[V1]
```

- `offset` = 先行ストリームの**フレーム数** − `d_f` を秒に変換したもの。先行が xfade 済みなら `len(x1)_f = len1_f + len2_f - d_f`（整数演算で追跡し、最後に `sec()` する）。
- `mode: handle`: `ext_from = ceil(d_f / 2)`、`ext_to = d_f - ext_from` として、事前に `from.out_f += ext_from`、`to.in_f -= ext_to` で切り出す。合成後のフレーム数 = `len_from + len_to - d_f` = 元のタイムライン上のフレーム数と一致する。
- `mode: overlap`: in/out はそのまま。`to.start_f` が `project.json` 上で既に `d_f` 分前倒しされている。
- トランジション無しの境界が混在するトラックでは、xfade 連鎖を **区間ごとに切り**、区間同士を `concat` する。
- `xfade` は両入力が同一解像度・fps・pix_fmt・一定フレームレートであること。§3 で保証。
- `xfade` の `offset`/`duration` は秒でしか渡せない。§3 で全フレームの pts が `k * den/num` に量子化されているため、`sec()` のマイクロ秒丸め（< 1µs）でフレームの取り違えは起きないが、**M1 のゴールデンテスト（29.97fps）で「合成後フレーム数 = 期待値」を必ず検証する**（12 章 ADR-09）。

**トランジションレジストリ**（`src/registry/transitions.ts`）: `transition=` に渡す名前は `resolveTransitionType()` を通す。

- **別名**を正規名にする（`crossfade` → `fade`）。CLI の保存時とレンダー時の両方で解決するので、手で書かれた `project.json` でも効く（従来は `cli/commands/transition.ts` のベタ書きだったため CLI 経由でしか効かなかった）。
- **登録されていない名前はそのまま `xfade` へ渡す**（素通し）。ffmpeg が持つ 50 種以上を本体に列挙すると二重管理になるうえ、今まで動いていた `--type` が通らなくなるため。登録済みの種類は「別名・パラメータ仕様・`requires` が付いているもの」という位置づけで、`doctor` の検査対象には `requires: ["xfade"]` として載る（`xfade` は元々必須なので必須集合は変わらない）。
- `params` は `:key=value` として `xfade` に足す。仕様の無いキーは従来どおり `/^[A-Za-z0-9_.+*\/() -]*$/`、仕様のあるキーは型に応じて色（`#rrggbb`）や式を受け取る。式（`custom` の `expr`）は `,` や `:` を含むのでシングルクォートで包み、`'` と `\` は拒否する。

### 4.3 先頭／末尾フェード（`montash fade`）

トラック合成後に `fade=t=in:s=0:n={in_f}`、`fade=t=out:s={total_f - out_f}:n={out_f}` を適用。

## 5. トラック間合成（映像）

トラック配列順（下 → 上）に `overlay` を重ねる。上位トラックのクリップはタイムライン上の絶対位置に置く必要があるため、**フレーム番号 `n` で `enable`** する。

```
[ovN]setpts=PTS+{sec(start_f)}/TB[ovN'];
[base][ovN']overlay=x={X}:y={Y}:enable='between(n,{start_f},{end_f - 1})':eof_action=pass:shortest=0[bN]
```

- `n` は base 側の出力フレーム番号（0 起点）なので整数比較で正確。
- `position` プリセットは **§6.2 のテキスト位置と同じ 1 つのレジストリ**（`src/registry/positions.ts`）。
  1 エントリが overlay の座標式と ASS の `\an` の**両方**を持ち、どちらも 3x3 グリッドの行・列から導く
  （overlay とテキストで受け付ける名前が食い違わない。13 章 D-16）。座標式は：

| preset | `\an` | x | y |
|--------|------|---|---|
| `top-left` | 7 | `{m}` | `{m}` |
| `top-center` | 8 | `(W-w)/2` | `{m}` |
| `top-right` | 9 | `W-w-{m}` | `{m}` |
| `middle-left` | 4 | `{m}` | `(H-h)/2` |
| `center` | 5 | `(W-w)/2` | `(H-h)/2` |
| `middle-right` | 6 | `W-w-{m}` | `(H-h)/2` |
| `bottom-left` | 1 | `{m}` | `H-h-{m}` |
| `bottom-center` | 2 | `(W-w)/2` | `H-h-{m}` |
| `bottom-right` | 3 | `W-w-{m}` | `H-h-{m}` |
| `x%,y%` | — | `W*{x}/100` | `H*{y}/100` |
| px | — | そのまま | そのまま |

  別名（統合前の綴りの違い）も受け付ける: `center-left` = `middle-left`、`center-right` = `middle-right`、
  `middle-center` = `center`。`--help` と hint には正規名 9 種だけを出す。

- `scale` はオーバーレイ側で `scale=iw*{s}:-2`（`WxH` 指定時は `scale={W}:{H}:force_original_aspect_ratio=decrease`）。
- アルファ付き PNG/ProRes 4444 は `format=yuva420p`（`keep_alpha`）または `rgba` を維持して overlay。
- 同一トラック内で時間的に重ならない複数オーバーレイは、それぞれ独立入力として順に overlay する。

## 6. テキスト（libass / ASS 生成）

テキストトラックの全クリップから **1 つの ASS ファイル**（`.montash/tmp/<hash>.ass`）を生成し、映像合成の最後（overlay の後、出力 `format` の前）に `subtitles` フィルタで焼く。生成 ASS は必ず 1 回。`mode: burn` の ASS 素材（§7）があれば、そのぶんだけ `subtitles` を後ろに続ける。

```
[bN]subtitles=filename='.montash/tmp/ab12.ass':fontsdir='.montash/tmp/fonts':original_size={W}x{H}[Vtext]
```

### 6.1 なぜ libass か

`drawtext` は自動折り返し・行単位のスタイル・フォントフォールバック（CJK と絵文字の混在）・複数行の背景ボックスが弱い。ASS/libass は位置（`\pos`, `\an`）、フェード（`\fad`）、縁取り／影、折り返し、太字／斜体、行内オーバーライドを一貫して扱え、字幕焼き込み（§7）と同じ経路になる。要 `--enable-libass`（`doctor` で `subtitles` フィルタの有無を確認。無ければ `settings.text_engine: drawtext` にフォールバックし、機能制限を警告）。

### 6.2 生成する ASS の構造

```
[Script Info]
ScriptType: v4.00+
PlayResX: {W}                      ; プロジェクト解像度 = px 座標が 1:1
PlayResY: {H}
WrapStyle: 0                       ; 0=スマート折り返し（wrap:true）/ 2=折り返さない（wrap:false）
ScaledBorderAndShadow: yes
YCbCr Matrix: TV.709

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: x1,Noto Sans CJK JP,96,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,2,2,5,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:03.00,x1,,0,0,0,,{\pos(960,540)\fad(500,500)}Summer Trip 2026
```

- **テキストクリップ 1 つ = Style 1 つ + Dialogue 1 行**（Style 名 = クリップ ID）。プリセットは Style の既定値を埋めるだけ。
- 色: `#RRGGBB[AA]` → ASS の `&HAABBGGRR`（ASS のアルファは `00` が不透明なので `AA' = 255 - AA`）。
- **位置**: プリセットは §5 の overlay と**同じレジストリ**（`src/registry/positions.ts`。13 章 D-16）。プリセット → `\an`（テンキー配置: 7 8 9 / 4 5 6 / 1 2 3）+ `Margin*`。`center` → `\an5` + `\pos(W/2,H/2)`、`bottom-center` → `\an2` + `MarginV`、`top-right` → `\an9` + `MarginR/MarginV`。`{x,y}` 指定 → `\an7`（左上基準。`align` が center/right なら `\an8`/`\an9` に切替）+ `\pos(x,y)`。`%` は W/H から px に解決。
- **背景ボックス**（`bg`）: `BorderStyle=4`（libass 拡張: 行ブロック全体を `BackColour` で塗る。padding は `Outline` 値）。`bg_padding` → `Outline`、縁取りが同時に必要な場合は `\bord` を行内オーバーライドで分離。libass が古く `BorderStyle=4` 非対応なら `3`（行ごとのボックス）にフォールバック。
  - **3 と 4 の実測**（ffmpeg 9.0.1 / libass、`AssBuildOptions.borderStyle` を振って白背景に焼いた 1 フレーム）: どちらも箱は出るが、**2 行のとき `3` は行ごとに箱が付いて幅が段違いになり、`4` は 2 行を覆う 1 枚の矩形**になる。字幕は 2 行が普通なので既定は `4`。生成側は**箱の色を `OutlineColour` と `BackColour` の両方に書く**ので、`4` を解さない古い libass でも「箱の色の太い縁取り」として読める形に落ちる（`3` へのフォールバックは `borderStyle: 3` で選べる。13 章 B-5 の環境差検証はまだ macOS の 1 環境のみ）。
- **縁取り／影**: `Outline`/`OutlineColour`、`Shadow`/`BackColour`（BorderStyle=1 のとき Shadow 色は `BackColour`）。影の x/y 個別指定は `\xshad`/`\yshad`。
- **フェード**: `\fad({round(sec(in_f)*1000)},{round(sec(out_f)*1000)})`（ミリ秒）。
- **複数行**: 入力の `\n` → `\N`。先頭スペースは `\h`。`align` は `\an` の列で表現。
- **時刻**: ASS はセンチ秒（0.01s）精度。`Start = floor(sec(start_f) * 100) / 100`、`End = ceil(sec(end_f) * 100) / 100` とする。1 フレーム（≥ 16.7ms @60fps）はセンチ秒より長いので、この丸めで前後のフレームに漏れることはない。
- **エスケープ**（`markup: plain`）: `{` → `\{`、`}` → `\}`、`\` → `\\`（`\N`/`\h` は生成側が付ける）。`markup: ass` は本文をそのまま通す（AI が `{\b1}強調{\b0}` のようなオーバーライドを書ける）。
- **フォント**: `fonts list` で解決した **ファイルをコピー／シンボリックリンクした `fontsdir`** を渡し、`Fontname` にはファミリー名を書く。これで fontconfig の有無（macOS / WSL）に依存しない。フォールバック用に CJK フォントを常に `fontsdir` に含める。
- `original_size={W}x{H}` を渡すと、プレビュー（プロキシ解像度）でも同じ ASS が正しく縮尺される（PlayRes と出力サイズが異なっても libass がスケールする）。

### 6.3 drawtext フォールバック（`text_engine: drawtext`）

libass 無しの環境のみ。テキストクリップごとに `drawtext=fontfile=...:textfile=...:enable='between(n,{start_f},{end_f-1})':alpha='...'` を積む。折り返し・`bg_padding`・`markup: ass` は非対応（`W_TEXT_ENGINE_LIMITED`）。文字列は `textfile=` 一時ファイル方式で渡す。

## 7. 字幕

| mode | ffmpeg |
|------|--------|
| burn（SRT/VTT） | SRT を ASS に変換して §6 の ASS に **Events として統合**（Style は `subtitle` クリップの `style` から生成、`offset_f` は変換時に加算）。1 回の `subtitles` で全部焼ける |
| burn（ASS 素材） | 素材のスタイルを尊重するため **別の `subtitles=filename=<asset.ass>:fontsdir=...`** を追加で通す（`offset_f` があれば時刻をシフトした一時コピー） |
| soft (MP4) | `-i subs.srt -c:s mov_text -metadata:s:s:0 language=ja -disposition:s:0 default` |
| soft (MKV) | `-c:s srt` または `-c:s ass` |

### 7.1 字幕クリップの `style` → ASS

`subtitle` クリップの `style` は **テキストクリップと同じ語彙**（`SubtitleStyleSchema` は `TextStyleSchema` からの `pick` + `margin_bottom`）で、`ass.ts` の純関数 `subtitleTextStyle()` が `TextStyle` に写してから §6.2 と同じ経路で Style 行を作る。字幕専用の解釈は持たない。

| `style` | ASS | 備考 |
|---------|-----|------|
| `font` / `size` / `color` | `Fontname` / `Fontsize` / `PrimaryColour` | 従来どおり |
| `outline: {width, color}` | `Outline` / `OutlineColour` | `BorderStyle=1` |
| `bg` / `bg_padding` | `BorderStyle=4` + `BackColour`（と `OutlineColour`）/ `Outline` | `bg` があるときは `outline` / `shadow` は描かない（同じ `Outline` の値を奪い合うため） |
| `shadow: {x, y, color}` | `Shadow` / `BackColour` | `x === y` のときだけ Style の `Shadow`。違えば `\xshad`/`\yshad` |
| `bold` | `Bold`（`-1` / `0`） | |
| `position` | `\an` + `Margin*`（+ `\pos`） | 既定は `bottom-center`（`\an2`）。列は `align` が決め、`align` の既定は `position` から導く |
| `align` | `\an` の列 | 既定は `position` 由来（`*-left` → left、`*-right` → right、他は center） |
| `margin_bottom` | Style の `MarginV` | 省略時は解像度の 5% |

`style` を 1 つも書かなければ Style 行は `BorderStyle=1, Outline=0, Shadow=0, Alignment=2` になり、この機能が入る前とバイト単位で同じ ASS が出る（`tests/unit/ffmpeg/ass.test.ts` のスナップショットで固定）。

## 8. 音声

### 8.1 クリップ単位

```
[i:a] aresample={SR}:async=1, aformat=sample_fmts=fltp:channel_layouts=stereo,
      [+ atempo={speed}（pitch_keep=true）| asetrate={SR*speed},aresample={SR}（pitch_keep=false）]
      atrim=start_sample=0:end_sample={smp(duration_f)}, asetpts=PTS-STARTPTS,
      [+ volume={gain_db}dB]
      [+ afade=t=in:ss=0:ns={smp(fade.in_f)}:curve={curve}]
      [+ afade=t=out:ss={smp(duration_f) - smp(fade.out_f)}:ns={smp(fade.out_f)}]
      adelay={smp(start_f) + offset_smp}S|{同}S          ← サンプル単位（S サフィックス）でタイムライン位置へ
[aN]
```

- `atrim`/`afade`/`adelay` はすべて **サンプル指定**（`start_sample`/`end_sample`、`ss`/`ns`、`...S`）。秒指定は使わない。
- `adelay` の負値は不可なので、`smp(start_f) + offset_smp < 0` になる場合は `atrim=start_sample={-値}` で先頭を削って `adelay=0S`。
- **ストリームの開始時刻差**: in/out は映像の先頭フレームを 0 とする時刻なので、素材の映像と音声で `start_time` がずれている場合（`asset.video.start_s` と `asset.audio.start_s`）は、音声の切り出し位置を `smp(in_f) + round((video.start_s - audio.start_s) * SR)` に動かす（終わりも同じだけ）。動かした結果が負になる（音声が映像より後に始まる）ぶんは、切り出しの直後に `adelay={不足ぶん}S:all=1` で無音を足す。どちらかの `start_s` が無い素材（#76 以前に import したもの）は差 0 として扱う。

### 8.2 トランジション音声（`acrossfade`）

隣接クリップの `audio: crossfade` は、`adelay` の前に `[a1][a2]acrossfade=ns={smp(d_f)}:c1=tri:c2=tri` で連結し、連結結果に 1 回 `adelay`。混在する場合は §4.2 と同様に区間分割して `concat=v=0:a=1`。

### 8.3 トラック合成・ダッキング

```
[a1][a2][a3]amix=inputs=3:duration=longest:normalize=0[A1];
[A1]volume={track_gain}dB[A1g];
[A1g]asplit[A1a][A1b];
[A2g][A1b]sidechaincompress=threshold={10^(thr_db/20)}:ratio={ratio}:attack={atk}:release={rel}:makeup={mk}[A2d];
[A1a][A2d]amix=inputs=2:duration=longest:normalize=0[Amix];
[Amix]atrim=end_sample={smp(total_f)},volume={master}dB[Aout]
```

- `--simple` ダッキング: `silencedetect` で A1 の発話区間を事前解析 → `volume='if(between(n,s1,e1)+...,{ducked},1)':eval=frame`（`n` はサンプル番号）を A2 に適用。
- 音声トラックが 1 つも無い区間は `anullsrc` を `amix` に含めて尺を保証し、最後に `atrim=end_sample={smp(total_f)}` で全長を固定する。

### 8.4 正規化（`loudnorm` 2 パス）

1. パス 1: 音声グラフのみ（`-vn`）で `loudnorm=I={i}:TP={tp}:LRA={lra}:print_format=json -f null -` を実行し measured 値を取得。
2. パス 2: `loudnorm=...:measured_I=..:measured_TP=..:measured_LRA=..:measured_thresh=..:offset=..:linear=true` を `[Aout]` の末尾に付与。
3. `preview build` では 1 パス（`linear=false`）または省略（`settings.preview.normalize=false`）。

### 8.5 区間レンダー（`render --from/--to`、`render split`。#77）

音声は区間 `[from, to)` の `AUDIO_RANGE_MARGIN_S`（10 秒）手前を原点とする**窓**で組み立て、最後に区間だけを `atrim` してからマスターゲイン・`loudnorm` を掛ける（loudnorm は区間で測る）。

- 窓に 1 サンプルもかからないグループは作らない（入力も開かない）。
- 窓の原点より前から始まるグループの先頭クリップは、窓の原点から読む（`atrim=start_sample` を進め、§2 の入力シークが効く）。速度変更・エフェクト付きのクリップ、原点がフェードイン中・フェードアウト中・次とのクロスフェードにかかるクリップは対象外で、先頭から読んで `atrim` で削る。
- トラックフェードの位置は窓の原点を引く。原点はトラックフェードの始まりより後ろに置かない（フェードイン付きのトラックがあれば原点 0）。
- `--simple` ダッキングの発話区間（秒）も窓の原点を引く。
- 出力は全尺レンダーの同じ区間とサンプル単位で一致する（tests/unit/ffmpeg/range-render.test.ts）。サイドチェイン・コンプレッサの状態だけは、窓の原点より前の音を見ないぶん最初の数百 ms で差が出うる（10 秒の余白で収束させる）。

### 8a. 音声クリップのエフェクト

`normalizeAudioClip` のチェーンで `volume=…dB` の直後、`afade` の前に `effects[]` を配列順で差し込む。対象は `target: "audio"` のエフェクトのみで、映像とはレジストリが別（同名でも混ざらない）。

組み込みは **`denoise` / `eq` / `compress`** の 3 種（§3a の表。映像と同じ `defineEffect` + 純関数の `build()` で書いてある）。典型的な喋りの下ごしらえは、この順に重ねる:

```
volume={gain_db}dB
  → highpass=f=80, afftdn=nr=10:nf=-50:nt=w        # denoise（環境ノイズと低域のゴロつき）
  → equalizer=f=3000:t=q:w=1:g=3                   # eq（子音を立てて明瞭度を上げる）
  → acompressor=threshold=0.1:ratio=4:...          # compress（声のばらつきを均す）
  → afade=…
```

エフェクトを 1 つも持たないクリップのフィルタは**従来と 1 文字も変わらない**（`buildEffectFilters()` が空配列を返す）。マスタの `loudnorm`（§8.4）はこの後段のトラック合成で掛かるので、クリップ単位の `compress` とは役割が別（前者は全体の平均音量合わせ、後者はクリップ内の山谷の圧縮）。

## 9. 出力段（レンダー）

| プリセット | 映像 | 音声 | コンテナ／備考 |
|-----------|------|------|----------------|
| `youtube-1080p` | `libx264 -preset slow -crf 18 -pix_fmt yuv420p -profile:v high -level 4.2 -g {round(2*num/den)} -movflags +faststart` | `aac -b:a 192k -ar {SR}` | mp4 |
| `youtube-4k` | 同上、`-crf 17 -level 5.1`、scale 3840x2160 | 同上 | mp4 |
| `instagram-reel` | 1080x1920、`--reframe` による crop、`-crf 20` | `aac 128k` | mp4、90 秒超で警告 |
| `web-preview` | 1280x720 `-preset veryfast -crf 28` | `aac 96k` | mp4 |
| `prores-422` | `prores_ks -profile:v 3 -pix_fmt yuv422p10le` | `pcm_s16le` | mov |
| `archive-h265` | `libx265 -preset medium -crf 22 -tag:v hvc1` | `aac 192k` | mp4 |
| `audio-only-mp3` | なし（`-vn`） | `libmp3lame -q:a 2` | mp3 |
| `gif` | `fps=15,scale=480:-1:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse` | なし | gif |
| `thumbnail` | `-frames:v 1 -q:v 2` | なし | png/jpg |

- 共通: `-y`（`--overwrite` 時のみ）、`-hide_banner -nostats -progress pipe:1`、`-map [Vout] -map [Aout]`、`-frames:v {total_f}`（尺の固定はフレーム数で）、`-r {num}/{den}`（`--fps` で別 fps 指定時は最終段に `fps=` を追加）、`-shortest` は使わない。
- `--hwaccel auto`: `h264_videotoolbox`（macOS）→ `h264_nvenc` → `h264_vaapi` → `h264_qsv` の順。ビットレート指定に切り替え、`-crf` は無視して警告。
- `--reframe center|left|right|<x>%`: タイムライン解像度で合成してから出力段で crop → scale する。crop の幅・高さ・オフセットは ffmpeg の式（`ih*9/16` など）ではなく **Bun 側で計算した具体値**を渡す。`yuv420p` は幅・高さ・オフセットがすべて偶数でなければならず、式のままだと奇数になりうるため、切り出し寸法は最も近い偶数へ丸め（元の寸法は超えない）、オフセットは偶数へ切り下げる。
  例: タイムライン 1920x1080 → `instagram-reel`(1080x1920) の `center` は `crop=608:1080:656:0,scale=1080:1920:flags=bicubic,setsar=1`（`left` は `x=0`、`right` は `x=1312`、`40%` は `x=524`）。省略時は crop せず、グラフ側の `scale=...:force_original_aspect_ratio=decrease,pad=...` でレターボックスする。
- `--two-pass`: `-pass 1 -f null /dev/null` → `-pass 2`。
- 終了後 `ffprobe -count_frames` で `render verify`（`nb_read_frames == total_f`、音声尺 ± 1 フレーム）。

## 10. プロキシ生成（`proxy build`）

```
ffmpeg -i A -vf "fps={num}/{den},scale=-2:{height},format=yuv420p" -c:v libx264 -preset veryfast -crf 28 -g {round(num/den)} -keyint_min {round(num/den)} -sc_threshold 0
       -c:a aac -b:a 96k -ac 2 -ar {SR} -movflags +faststart -avoid_negative_ts make_zero .montash/cache/{id}/proxy.mp4
```

- **プロジェクト fps に変換し、`start_time = 0`** で生成する。これにより原本と同じ `in_f/out_f` がプロキシにそのまま使え、GOP = 1 秒でシークが速い。
- サムネイル: `fps=1/{interval_s},scale=160:-2,tile={cols}x{rows}`。`thumbs.json` には `interval_f` を書く。
- 波形: `-ac 1 -ar 8000 -f s16le -` を Bun 側で 80 サンプル単位のピークに集約（100 点/秒）。

## 11. プレビュー合成（`preview build`）

映像はセグメントキャッシュ、音声は全体 1 パス、最後に mux する。

### 11.1 映像セグメント

1. タイムラインを **セグメント境界** で分割する。境界 = 映像／テキストトラックのクリップ開始／終了、トランジション開始／終了の和集合（フレーム単位）。最小セグメント長 60 フレーム程度に統合し、**xfade 区間は必ず 1 セグメント内に含める**。
2. 各セグメントについて、関係するクリップ・効果・`settings`・ASS からハッシュを計算。`.montash/preview/segments/<hash>.mp4` があれば再利用。
3. 無いセグメントだけ §2〜§7 の映像グラフを `--from_f/--to_f` で生成する（入力はプロキシ、`-an`、出力は `libx264 -preset ultrafast -crf 30 -g 30 -pix_fmt yuv420p -r {num}/{den}`、全セグメント同一パラメータ）。`--parallel N` で並列。テキストは **セグメント開始を 0 とした時刻にシフトした ASS** を生成して焼く。
4. `ffmpeg -f concat -safe 0 -i list.txt -c copy video.mp4`（無再エンコード。全セグメントがフレーム数で切れているため継ぎ目は正確）。

> **外部ファイルを参照するエフェクト（docs/13 D-19）**: 2 のハッシュは `filterComplex` 由来なので、エフェクトの増減・パラメータ変更には自動で追随する。`lut3d` のように外部ファイルを**パス**で参照するエフェクトは、パスが同じまま中身が差し替わっても `filterComplex` が変わらないため、`EffectSpec.externalFiles(params)` で参照先を申告する。ホストはそのパスを stat し、`{ path, size, mtime }` をセグメント指紋・音声指紋・`previewFingerprint()`（ready / stale の判定）に混ぜる。
>
> - I/O は `ffmpeg/effect-files.ts` だけで行い、`graph/` と `registry/` は純関数のまま（loudnorm / ducking / effect-analysis と同じ「外で測って値で渡す」パターン）。
> - 相対パスはアセットと同じくプロジェクトディレクトリ基準。存在しないファイルは size / mtime なしで通す（レンダー時に ffmpeg のエラーになる）。
> - **申告が 1 件も無ければ指紋の材料に何も足さない**ので、ハッシュは従来と一致する（既存のセグメントキャッシュは無効化されない）。

### 11.2 音声（全体 1 パス）

- §8 の音声グラフをタイムライン全体で実行し、`audio.m4a`（`aac 96k`）を生成する。映像デコードを伴わないので数秒で終わる。
- 音声に影響する部分（音声クリップ・ゲイン・フェード・ダッキング・トランジション音声）のハッシュが前回と同じなら再利用。
- **理由**: AAC はエンコーダ遅延（priming）があり、セグメントごとに音声を含めて `-c copy` concat すると境界でクリック・ズレが出る。音声を 1 本にすればこの問題を根本的に避けられる。

### 11.3 mux

```
ffmpeg -i video.mp4 -i audio.m4a -c copy -movflags +faststart timeline.mp4
```

`timeline.json` を書き、WebSocket で `preview.state: ready`。`--audio-only` は 11.2 だけを実行して `audio.m4a` を配信する。

## 12. `--dry-run` / `explain render` 出力例（29.97fps）

```
# inputs
ffmpeg -hide_banner -nostats -progress pipe:1 \
  -ss 2.002000 -to 14.764750 -i /raw/clip_a.mp4 \       # c1: in_f=60 out_f=435 (+8f handle for t1 → 443)
  -ss 0.000000 -to 20.253567 -i /raw/clip_b.mp4 \       # c2: in_f=0 out_f=600 (−7f handle → in −7 は 0 で clamp 不可 → validate 済)
  -stream_loop -1 -i /raw/bgm.mp3 \                     # c_bgm (loop)
  -loop 1 -framerate 30000/1001 -t 44.544500 -i /raw/logo.png \  # o1
  -filter_complex "
    [0:v]fps=30000/1001,scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p,trim=end_frame=383,setpts=PTS-STARTPTS[v0];
    [1:v]...,trim=end_frame=607,setpts=PTS-STARTPTS[v1];
    [v0][v1]xfade=transition=fade:duration=0.500500:offset=12.278933[V1];        # d_f=15, offset=(383−15)f
    [3:v]scale=iw*0.12:-2,format=yuva420p,colorchannelmixer=aa=0.9,setpts=PTS+0/TB[ov1];
    [V1][ov1]overlay=x=W-w-24:y=24:enable='between(n,0,1334)':eof_action=pass[b1];
    [b1]subtitles=filename='.montash/tmp/ab12.ass':fontsdir='.montash/tmp/fonts':original_size=1920x1080[Vout];
    [0:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=end_sample=613413,asetpts=PTS-STARTPTS[a0];
    [1:a]...[a1];
    [a0][a1]acrossfade=ns=24024[A1];
    [2:a]atrim=end_sample=2138136,volume=-12dB,afade=t=out:ss=2042040:ns=96096[a2];
    [A1]asplit[A1a][A1b];
    [a2][A1b]sidechaincompress=threshold=0.0316:ratio=8:attack=20:release=500[A2d];
    [A1a][A2d]amix=inputs=2:duration=longest:normalize=0,atrim=end_sample=2138136[Aout]
  " \
  -map "[Vout]" -map "[Aout]" -frames:v 1335 -r 30000/1001 \
  -c:v libx264 -preset slow -crf 18 -pix_fmt yuv420p -g 60 -movflags +faststart \
  -c:a aac -b:a 192k -ar 48000 \
  out/my-vlog.mp4
```

## 13. 既知の落とし穴と対策

| 問題 | 対策 |
|------|------|
| `xfade` が VFR 入力で失敗 | §3 で必ず `fps=` を通す |
| `xfade` の `offset` 秒指定とフレーム境界のズレ | 全 pts を `fps=` で量子化してから `sec()` をマイクロ秒精度で渡す。29.97fps のゴールデンテストでフレーム数を検証 |
| `-ss` 前置で B フレームによりズレ | `-accurate_seek`（既定）+ `fps=` + `trim=end_frame` で長さを固定 |
| ASS の時刻がセンチ秒精度 | Start は floor、End は ceil。1 フレーム > 10ms なので隣接フレームに漏れない |
| ASS の特殊文字 | `{` `}` `\` をエスケープ（`markup: plain`）。ファイル名は `.montash/tmp/` の短い相対パス |
| ASS のフォント解決が環境依存 | `fontsdir=` に解決済みフォントファイルを集めて渡す。CJK フォールバックを常に同梱 |
| libass 無しビルド | `doctor` が検出し `text_engine: drawtext` にフォールバック（機能制限を警告） |
| `overlay` の `enable` で最終フレームが残る | `eof_action=pass` と `-frames:v {total_f}` |
| AAC の priming による concat 境界のクリック | 音声はセグメント化せず全体 1 パス（§11.2） |
| `amix` で音量が下がる | `normalize=0` |
| `sidechaincompress` の threshold 単位 | dB → 線形値（`10^(dB/20)`）に変換 |
| 29.97fps でフレーム→サンプルが非整数 | `smp()` で丸め（誤差 < 1 サンプル）。`offset_smp` はサンプル native |
| 入力数上限（`-i` が多すぎる） | 64 超で `split` 方式へ切替 |
| `loudnorm` 2 パスの時間 | preview では省略。render は `-vn` の音声グラフのみで測定 |
| WSL で `/mnt/c` の I/O が遅い | `import --copy` で ext4 側へコピー推奨（`doctor` が警告） |
