# s3-analyzer 伪标签实验（第二轮独立标注）

把 [ikuto32/s3-analyzer](https://github.com/ikuto32/s3-analyzer) 的离线 Rust 分析器
当成**第二个独立的结算表读数器**，给本机录像补 8 人 K/D/大招/涂地标签，并和
SplatNet 3 真值逐格对账。

- 分支：`feat/scanner-pseudo-lab`
- 对账真值：`data/ground-truth/truth/`（SplatNet 3，`src/ground_truth` 同步）
- 交付物：`video-analyzer/tools/s3analyzer_label/`（转换 + 对账 + 10 个单测）、
  `video-analyzer/pseudo-labels/s3-analyzer/`（中文 2 局、16 人、64 个数字格）、
  `video-analyzer/pseudo-labels/s3-analyzer-ja/`（日文 2 局有表 + 1 局仅 HUD）
- 上游版本：`3d52b79c95c60d69475aaf80474b6886dd0f93bf`（2026-12-04），`s3 0.2.0`
- 构建/运行都在 `%TEMP%\opencode\s3-analyzer\`，仓库里没有任何该项目的源码、模型或字形模板

---

## 0. 结论摘要

1. **它读不了中文文字，但读得懂中文画面的数字。** 上游 README 明说只支持日语游戏画面，
   字形模板也只有 298 个日文字形；可是结算表是「图标 + 数字」，所以 8 人表的
   **击杀/死亡/大招/涂地 64/64 与 SplatNet 3 真值完全一致**（中文 2 局 × 8 人 × 4 栏）。
   日语 UI 的 2 局同样 64/64（见 §4b）。
2. **这是对 sendou 扫描器死亡矩阵的独立复核。** 第一轮用 sendou 的 1 Hz 状态矩阵数出
   「逐格死亡 16/16」；这次换一个完全不同的实现，从结算表直接读出同样的 16 个死亡数，
   仍然 16/16。两条独立链路互证，这批标签可以放心当评测/校准真值。
3. **文字类依旧全废。** 规则 0/2、场地 1/2（12-01 把 Hagglefish 读成 `amabi`）、
   击杀信息流不稳（2/3、4/6、13/12、5/5）、死亡横幅 0（中文「阵亡!」不认识）。
   结论和第一轮一致：**能用的都是图标和数字，失效的都是文字。**
4. **没有增加新的结算表覆盖。** 5 盘录像里只有 2 盘有 8 人表，和 sendou 的结论一致
   （23 盘里 2 盘 + 1 盘回放）。这轮的增量是**准确性证据**，不是覆盖面。
5. **不做运行时依赖。** 它是离线 Rust CLI、没有 API、只面向日语画面；只作为离线标注
   黑盒，不进入 `live_next` 或 GUI 的任何运行路径，也不改模型、不重训。

---

## 1. 合规与边界

- **上游没有声明 license**（仓库根没有 LICENSE；只在站点「このサイトについて」列了
  依赖的许可证）。这比第一轮的 AGPL 更严格，所以：
  - 不复制、不移植、不 vendor 它的源码、模型、字形模板、图标素材；
  - 只读取它从**我们自己的录像**里导出的 JSON，再用我们自己的 clean-room
    转换器（`tools/s3analyzer_label/convert.ts`）重写成仓库自己的 schema；
  - 转换时**丢弃玩家名**，只保留队伍、名次和数字；
  - 原始 `battle JSON` 不提交，留在 `%TEMP%`；仓库里只有派生标签、成对映射和对账结果。
- 没有登录、没有绕过验证；录像只读，处理全程在本机。
- 没有读取或修改生产 `s3si.exe`、根检出、`E:\recording` 原始录像。

---

## 2. 语言门槛：为什么"不支持中文"却还能出数

上游 README 写得很直白：`ゲームの表示言語が日本語の画面だけを読み取れます`。
逐项确认过，不是配置问题：

| 证据 | 结果 |
| --- | --- |
| `data/glyphs/fonts.json`（浏览器/默认 glyph 路径的字形模板） | 298 个字符：127 个假名 + 87 个日文汉字；`の/こ/り/た/お/し` 有，`剩/余/击/倒/阵/亡/护/罩/坏` 全无 |
| `rust/src/readers/detectors/mod.rs` | 直接匹配 `をたおした` / `やられた!` / `のこり` / `リード!` / `ガチ` / `ナワバリ` 等日文字面量 |
| 本机录像抽帧 | 简体中文 UI：`领先!`、`剩余`、`阵亡!`、`击倒了…`、`敌方防护罩被破坏了!` |

所以文字检测（击杀栏、阵亡横幅、规则/场地名）在中文下必然失效；但结算表的
**数字栏和图标**与语言无关，这是这轮能拿到 64/64 的原因。

> 注意：它内部的字段叫 `kill_or_assist`，但从画面读到的其实是**击杀列**
> （12-01 的 20/16/16/13 与真值 `kill` 完全一致，而不是 `kill+assist` 的 29/20/21/15）。
> 助攻列没有读出来，标签里保持 `null`，不要当 0。

---

## 3. 构建与运行（本机可复现）

本机只有 VS 2019（16.11）。`ort` 的 `download-binaries` 拉的是用新版 MSVC STL 编的
静态库，链接时报 42 个 `__std_*_vectorized` 未解析符号。绕开方式（改的是 `%TEMP%`
里的临时检出，不进仓库）：

```powershell
git clone --depth 1 https://github.com/ikuto32/s3-analyzer.git "$env:TEMP\opencode\s3-analyzer"
cd "$env:TEMP\opencode\s3-analyzer\rust"

# 1) 改成运行时加载 ORT，避开 VS2019 链接不过的静态库
#    Cargo.toml: features = ["directml", "cuda", "load-dynamic"]
cargo build --release --bin s3

# 2) 官方 1.32 运行库 + rapidocr 里的 PP-OCRv6 识别模型
#    onnxruntime-win-x64-1.32.0.zip -> onnxruntime.dll
#    python -m pip download rapidocr --no-deps -> rapidocr/models/PP-OCRv6_rec_small.onnx
#    -> data/models/PP-OCRv6_rec_small.onnx
$env:ORT_DYLIB_PATH = "<...>\onnxruntime.dll"

# 3) 跑一盘录像（中文 UI 用默认 glyph 路径即可；OCR 只补 3 个栏位）
s3 analyze "E:\recording\2026-12-04 14-25-56.mkv" --device cpu --out "$env:TEMP\s3out\2026-12-04.json"
```

实测吞吐：383 s 录像 58 s（6.6× 实时），345 s 录像 72 s（4.8× 实时），单 worker。

---

## 4. 结果：结算表 64/64

`video-analyzer/pseudo-labels/s3-analyzer/COMPARISON.md`（可重跑）：

| 字段 | 一致 | 可比 | 准确率 |
| --- | ---: | ---: | ---: |
| 击杀 | 16 | 16 | 100% |
| 死亡 | 16 | 16 | 100% |
| 大招 | 16 | 16 | 100% |
| 涂地 | 16 | 16 | 100% |
| **全部** | **64** | **64** | **100%** |

| 录像 | 8 人表 | 结局 | 场地（s3 / 真值） | 规则 |
| --- | ---: | --- | --- | --- |
| `2026-12-04 14-25-56` | 8/8 | LOSE ✓ | `amabi` / Undertow Spillway ✓ | 空 / CLAM |
| `2026-12-01 08-07-44` | 8/8 | LOSE ✓ | `amabi` / Hagglefish Market ✗ | 空 / LOFT |

`amabi` 是它内部的海女美術大学（Undertow Spillway）键；12-01 那局真值是
Hagglefish Market，所以**场地不可信**——和中文 UI 下文本失配一致。

---

## 4b. 日语 UI 批次（2026-12-09）：也是 64/64

同一天换了日语 UI 的录像，用 `--ui-lang ja` 重跑，产物在
`video-analyzer/pseudo-labels/s3-analyzer-ja/`（3 局，其中 2 局有 8 人表）：

| 录像 | 8 人表 | 结局 | 场地（s3 / 真值） | 规则（s3 / 真值） | HUD 击杀/死亡/大招（真值） |
| --- | ---: | --- | --- | --- | --- |
| `2026-12-09 13-19-25` | 8/8 | LOSE ✓ | `yagara` / Bluefin Depot ✗ | `hoko` / GOAL ✓ | 9/10/5（9/10/5） |
| `2026-12-09 13-33-02` | 8/8 | WIN ✓ | `manta` / Manta Maria ✓ | `area` / AREA ✓ | 6/8/5（10/8/5） |
| `2026-12-09 13-25-48` | 0/8 | LOSE ✓ | — / Bluefin Depot | `hoko` / GOAL ✓ | 5/7/3（8/7/3） |

- 两局有表的录像 **64/64 格（8 人 × 4 栏）与 SplatNet 3 完全一致**，和中文批次同分。
- 日语 UI 下规则读得对（中文批次是 0/2）；场地仍会错（`yagara` 是ヤガラ市場，
  实际是ネギトロ炭鉱 / Bluefin Depot），继续不参与计分。
- HUD 击杀是分析器自己数的，比结算表少：它只数自己的击杀，miss 掉的那几杀
  没有出现在击杀栏里。**标签用结算表，不用 HUD。**
- 第三局（13-25-48）玩家跳过了结算表，只有 HUD 数，不能当 8 人标签。

同一天还有 2 盘**英语 UI** 录像（`13-42-11`、`13-48-50`）：规则/场地/结局全空，
HUD 数也不对（11/6/2 vs 真值 14/9/3；4/4/5 vs 11/5/5）。上游只支持日语画面，
英语批次不产出标签。

---

## 5. 覆盖与失效项

对 5 盘录像各跑一遍（总计约 6 分钟墙钟）：

| 录像 | 结算表 | HUD 击杀 | HUD 死亡 | HUD 大招 | 备注 |
| --- | --- | ---: | ---: | ---: | --- |
| `2026-12-04 14-25-56` | ✅ 8 人 | 2 / 真值 3 | 0 / 真值 5 | 2 / 真值 3 | 有表 |
| `2026-12-01 08-07-44` | ✅ 8 人 | 4 / 真值 6 | 0 / 真值 8 | 5 / 真值 5 | 有表 |
| `2026-12-04 14-37-11` | ❌ | — | 6 | — | 无 8 人表 |
| `2026-12-06 15-59-15` | ❌ | 5 | 0 | — | 无 8 人表；击杀与 `live_next` 的 5 一致 |
| `2026-11-29 07-04-37` | ❌ | 13 / 人工真值 12 | 0 / 真值 7 | 4 / 真值 4 | 无 8 人表；击杀多 1 |

- **HUD 死亡恒为 0**：中文「阵亡!」横幅不在字形表里；这不是标签，不能用于校准。
- **HUD 击杀不稳定**：中文击杀栏部分可读（2/3、4/6、13/12、5/5），偏差 ±1～2，
  只能当弱信号。
- **规则永远为空**；场地 1/2。文字识别不该用于任何结论。
- **只有 2/5 盘有 8 人表**，和第一轮 sendou 的 2/23 一致；回放类同样没有。

---

## 6. 这轮标签怎么用

- **可用**：有 8 人结算表的局，逐人 `kills / deaths / specials / paint` 直接当
  评测真值；目前覆盖 2 局 16 人 64 格，且与 SplatNet 3 100% 一致。
- **交叉验证**：和第一轮 sendou 的 `status_deaths` 对照，两条实现独立得到同一组
  死亡数（16/16），说明"顶部状态条 → 死亡边沿"和"结算表 OCR"都没系统偏差。
- **不要用**：它的规则/场地/击杀流/死亡流；也不要把它接进运行时。
- 标签格式见 `video-analyzer/pseudo-labels/s3-analyzer/<match>.jsonl`：
  `match_start`、`hud_deaths`、8 条 `result`、`match_end`；`source: "s3-analyzer"`。

---

## 7. 复现

```sh
# 1) 转换（输入是 s3 analyze 写出的 battle JSON；原始文件不入库）
deno run --allow-read --allow-write \
  video-analyzer/tools/s3analyzer_label/convert.ts \
  --battle "$TEMP/opencode/s3out/2026-12-04.json" \
  --battle "$TEMP/opencode/s3out/2026-12-01.json"

# 日语 UI 的录像显式声明语言（默认 zh-Hans，行为不变）
deno run --allow-read --allow-write \
  video-analyzer/tools/s3analyzer_label/convert.ts \
  --dir "$TEMP/opencode/s3in-ja" --ui-lang ja \
  --out video-analyzer/pseudo-labels/s3-analyzer-ja

# 2) 对账（默认读 data/ground-truth/truth 和同目录的 pairs.json）
deno run --allow-read --allow-write \
  video-analyzer/tools/s3analyzer_label/compare.ts

# 3) 单测
deno test --allow-read --allow-write --allow-run video-analyzer/tools/s3analyzer_label/

# 或在 video-analyzer/ 下
deno task labels:s3:compare
deno task labels:s3:test
```

---

## 附录：文件

| 文件 | 内容 |
| --- | --- |
| `tools/s3analyzer_label/convert.ts` | battle JSON → `PseudoLabel` jsonl + summary + manifest；丢名字、保留数字 |
| `tools/s3analyzer_label/compare.ts` | 按涂地配对 8 人，逐格对 SplatNet 真值，写 `comparison.json` / `COMPARISON.md` |
| `tools/s3analyzer_label/convert.test.ts` | 6 个单测：命名、POV 侧、多局切分、CLI/manifest/重复 `--battle`、`--ui-lang` |
| `tools/s3analyzer_label/compare.test.ts` | 4 个单测：涂地配对、武器兜底、逐格计分、Markdown |
| `pseudo-labels/s3-analyzer/*.jsonl` | 2 局各 11 行：`match_start` + `hud_deaths` + 8×`result` + `match_end` |
| `pseudo-labels/s3-analyzer/*.summary.json` | 逐局摘要（含 `self` 行、HUD 计数、覆盖位） |
| `pseudo-labels/s3-analyzer/pairs.json` | 录像 ↔ 真值 `played_at` 的显式映射（可审计） |
| `pseudo-labels/s3-analyzer/COMPARISON.md` | 人读对账；`comparison.json` 是机器读版本 |
| `pseudo-labels/s3-analyzer/manifest.json` | 派生文件清单 + sha256 |
| `pseudo-labels/s3-analyzer-ja/` | 日语 UI 批次：3 局 jsonl/summary + `pairs.json` + 对账 + manifest（`ui_lang: ja`） |
