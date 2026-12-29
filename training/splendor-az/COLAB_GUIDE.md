# Google Colab 零门槛云端训练指南（Wave 3 · 冲刺人类高手全局涌现智能）

本指南对应 `feat/superhuman-az-trainer-v2`（`Notebook v3.0`），提供两条清晰平滑的训练路径：**路径 A（从 iter 150 零浪费热续训 `v1.5`）** 与 **路径 B（从零训练 `v2` Deep-to-Pointer 架构）**。所有进度均通过原子写盘自动保存在你的 **Google 云盘（Google Drive）** 中，断网或关机后重跑第 1→2→3 格即可无缝续训。

---

## 一、打开笔记本与选卡

1. 打开 `training/splendor-az/colab_train.ipynb`（分支 `feat/superhuman-az-trainer-v2`）。
2. 点击菜单 **「代码执行程序」→「更改运行时类型」→「硬件加速器」**：
   - **A100 GPU**：默认 `full_sims=512`（最推荐，适合路径 B 300k~500k 局冲刺）。
   - **L4 GPU**：默认 `full_sims=384`。
   - **T4 GPU**：默认 `full_sims=256`。

---

## 二、两条训练路径如何选（第 3 格 `TRAIN_PATH` 开关）

### 路径 A：`A_warmstart_v15`（推荐先跑，零浪费热续训）
- **适用**：已有 `iter 150` 的 `best.pt`（或 `latest.pt`），想以最低成本验证深搜 + 修正训练信号 + `v1.5` 视野增强的提分幅度。
- **自动完成**：
  - 复用 `34×32` 原全零槽位填入：公开残余牌堆统计、市场牌显式对手威胁、各席上步公开意图（严格 $S_5$ 等变、零盲牌泄露）；
  - 安全将新增特征输入列置零，保证热启动第 0 步输出与 `iter 150` 完全一致；
  - 默认启用 KataGo 配方：`fast_pol_weight=0.0`、`val_label_smooth=0.02`、`max_considered=8`、`c_scale=0.5`、`mcts_val_blend=0.25`、PFSP 池 `24`。
- **填写**：若从独立 `best.pt` 热启动，将路径填入 `INIT_FROM_CKPT`（留空则自动续训云盘既有 `latest.pt`）；可选填 `ANCHOR_CKPT` 指向冻结的 `v1-iter150 best.pt` 以追踪相对 Elo。

### 路径 B：`B_fresh_v2`（架构跃升，冲刺天花板）
- **适用**：在路径 A 验证收益后，或直接用 A100/L4 冲刺 **300k~500k 局**。
- **架构升级**：`entity_layers=3` + **Deep-to-Pointer 战略回传**（4 层深层塔的 `cls_policy` 与 `cls_tempo` 投影融合进所有 Pointer 头）+ `final_bought_diff` 辅助头（强化 15 分少牌平分决胜）。
- **存档隔离**：自动写入云盘子目录 `MyDrive/gem-trade-az/v2/`，绝不覆盖路径 A 权重。

---

## 三、如何判断是否涌现人类高手级棋力？

每 `EVAL_EVERY` 轮自动输出三份核心报表：
1. **考官战报（全席位轮换）**：包含原有考官 + **极简速攻 `MinimalistRush`** + **控色锁喉 `ColorLock`** + 集火围剿加试。
2. **锚点 Elo 估算**：若配置了 `ANCHOR_CKPT`，直接输出 2p / 3p / 4p 相对 `v1-iter150` 的 Plackett-Luce Elo 净胜。
3. **40 道人类高手战术题库**：覆盖一步绝杀与防反超、提前卡位截胡、超 10 颗反直觉归还、弃贵族抢速终局、15 分少牌平分决胜、控色断源 6 大概念，直接打印 Top-1 / Top-3 命中率。

---

## 四、一键导出 INT8 权重包与黄金对拍样本

运行第 4 格（确保 `EXPORT_PATH` 与训练路径一致），自动产出：
- `splendor_az_int8.bin`（INT8 量化权重）
- `splendor_az_int8.json`（含 `format`: `splendor-hybrid-int8-v1` / `splendor-hybrid-int8-v1.5` / `splendor-hybrid-int8-v2`、`archVersion`、`encoderVersion`、`perPcTemperature` 与 SHA-256）
- `splendor_az_int8_golden.json`（供主仓 JS / WASM SIMD 引擎数值对拍）
- `splendor_az_int8_bundle.zip`（便携打包并自动触发下载）
