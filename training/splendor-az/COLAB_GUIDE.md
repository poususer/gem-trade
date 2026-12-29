# Google Colab 零门槛云端训练指南（Final Edition · UniGER-Net v3-Extreme）

本指南对应 `feat/superhuman-az-trainer`（`Notebook v4.0`），默认推荐终极架构 **`UniGER-Net v3-Extreme` (`--arch v3`)**，同时保留 `v1/v1.5/v2` 兼容对照。所有进度通过双代原子写盘自动保存在 **Google 云盘（Google Drive）** 中，断网或关机后重跑第 1→2→3 格即可无缝续训。

---

## 一、打开笔记本与选卡

1. 打开 `training/splendor-az/colab_train.ipynb`（分支 `feat/superhuman-az-trainer`）。
2. 点击菜单 **「代码执行程序」→「更改运行时类型」→「硬件加速器」**：
   - **A100 GPU**：~13h 跑穿 12M 决策（7.89 亿叶评估）。
   - **L4 GPU**：~27–39h 跑穿 12M 决策（推荐默认）。
   - 开训 30 分钟自动输出吞吐自检报告 `throughput_report.json`（L4 止损门 `≥ 6,000 叶/s`）。

---

## 二、三条训练路径如何选（第 3 格 `TRAIN_PATH` 开关）

### 推荐默认：`V3_uniger_extreme`（终极定稿）
- **统一 6 层全实体 Transformer**：`39 实体 × 96 维` + 连续核心前缀 `Core-FFN (96→576→96)` + 融合 `QKV(96→192)` + 零带宽图内精确非线性 `F_nl(a,i)` + 闭式 `9→12` 洗色去幻觉 + 显式最强对手对比 Value Head。
- **吞吐优化**：GPU 静态图 `torch.compile(mode="reduce-overhead")` + Rust `std::thread::scope` 多线程 Bank A/B 双缓冲异步推理 + 锁页 FP16 传输；因网络严格代数 $S_5$ 等变，取消冗余 120× CPU 在线置换。
- **训练闭环**：`K=2` 多粒子共享根 Gumbel MCTS（`64→160→256` 深搜 25%）+ 分层采样（40% 深搜策略池 + IPW 无偏价值）+ Blunder/Swing/Clutch 重启池（重启局物理清零 `L_v = L_score_diff = L_bought_diff = 0`）+ 4 个精简辅助头动态软限幅 `α_aux` + 末 10% FP16-scale 精确 QAT。
- **导出体积**：`splendor_az_v3.bin` **≤ 1.05 MiB**（精确 `~0.993 MiB`，36 个 INT8 矩阵 + 全 FP16 敏感层，剥离全部辅助头）。

### 兼容对照：`A_warmstart_v15` / `B_fresh_v2`
- 保留原 `v1/v1.5/v2` 热续训与对照路径，存档目录自动隔离，绝不互相覆盖。

---

## 三、一键导出 `splendor-hybrid-int8-v3` 与黄金对拍包

运行第 4 格，自动产出：
- `splendor_az_v3.bin`（~`0.993 MiB` INT8+FP16 混合权重）
- `splendor_az_v3.json`（含 `format: "splendor-hybrid-int8-v3"`, `perPcTemperature`, `modelConfig`, `sha256`）
- `splendor_az_v3_golden.json`（覆盖 `2p/3p/4p × act/return/goal × 不同 starting_seat` 的黄金对拍样本）
- `splendor_az_v3_bundle.zip`（便携打包并自动触发下载）
