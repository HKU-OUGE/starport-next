---
name: starport-local-gpu
description: 在 Starport Next 接入已有的本机隔离 GPU 训练服务，或用项目计算 MCP 在本机单卡训练、查日志、取消和下载结果。适用于复用 base 或 a3-ea 环境、检查显卡是否可用及处理本机训练失败。
---

# 本机 GPU 训练

先确定当前在项目环境还是可信控制端。用户只想检查时读状态，用户要求训练时再提交。

## 在项目中使用

1. 调用 `compute_health`，选择返回的 `adapter: starport-local` 节点。检查 `ready`、`acceptingNewJobs`、`busy` 和 `environments`。项目需要 Isaac Lab 时选择已验证的 `a3-ea`。设备端只使用项目能力令牌。
2. 通过 `compute_submit` 指定节点 ID、`gpus: 1`、`language: python`、入口、依赖文件和时间上限。例如：
   ```json
   {"node":"local","gpus":1,"environment":"a3-ea","entry":"train.py","local_files":["train.py","config.json"],"cpus":4,"memory_gib":8,"timeout":600}
   ```
   输入文件使用项目相对路径，最多 16 个、合计 16 MiB。使用 `base` 时省略 CPU 和内存参数。训练结果写入 `/output`。旧版 MCP 如果没有 `environment` 参数，先核对节点的默认环境。
3. 保存返回的任务 ID。用 `compute_status` 和 `compute_logs` 跟踪，下一次读取使用 `next_cursor`。只在用户要求时对该任务调用 `compute_cancel`。任务结束后核实 `resources_released`，再通过 `compute_download` 下载到新路径并与任务的 SHA-256 核对。
4. `local_task_limit` 或 `local_cleanup_pending` 表示共享设备正忙，等它释放。提交结果不确定时先用 `compute_jobs` 对账，禁止重复提交或切换到云端。环境错误先查启动器权限、驱动库版本和 gVisor 支持列表，保留故障日志与隔离限制。

## 在控制端接入

如果缺少本机节点，定位包含 `scripts/configure-local-training.mjs` 的 Starport Next 仓库，按仓库中的 `docs/LOCAL-GPU.md` 操作。先确认控制端有可用的已有隔离训练 API 和私有普通任务令牌文件；若缺少，说明需要哪项。不要索取聊天明文凭证或传递管理令牌。

在控制端用 `node scripts/configure-local-training.mjs --config private/host-control.json --token-file secrets/local-training.token` 检查，路径以实际配置为准。确认识别到受控本机服务，再按授权追加 `--apply`。计算服务由原调度器分配，接入过程只需更新 Next 配置。先核实 Next 工作区是否空闲，再加载配置。项目环境如需更新，按对应平台说明检查原运行时摘要并重新验收。避免改变现有网络、其他节点的默认选择或运行中的训练。

首次验收可将 [单卡小任务](scripts/smoke.py) 放入项目，通过上述步骤提交，或用入口文件名 `smoke.py` 将脚本内容传给 `compute_submit.files`。核对日志里的 `training_complete`、产物 `report.json`、损失下降和资源释放。禁止在控制宿主直接执行训练脚本。
