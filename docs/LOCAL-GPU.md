# 用本机 GPU 训练

Next 将 `local` 显示在「计算服务器」中。工作区提交代码，原有 Starport 隔离训练服务负责执行、联网和资源分配。Mac 和 Next 共用同一个本机任务名额。

## 控制端接入

前提是已有运行中的隔离训练 HTTP 服务，提供 `/health`、`/jobs`、日志和产物接口，使用单卡调度和受控代理。选择标准服务的本机回环入口。健康响应必须包含 `network: router-proxy-only`、`max_parallel_local: 1`、`targets.local` 和相应环境。仅安装普通控制台或持有一块显卡，还需要先部署受信训练执行器。

在安装目录之外的私有配置目录中准备好 `host-control.json` 和 `secrets/local-training.token`。后者仅存已有训练服务的普通任务令牌，按当前用户设置读写权限，Linux/macOS 使用 `0600`。令牌文件的路径相对于配置文件。不要将它放到项目、聊天或仓库。

在 Next 仓库根目录执行，按实际位置替换参数：

```sh
node scripts/configure-local-training.mjs --config private/host-control.json --token-file secrets/local-training.token
node scripts/configure-local-training.mjs --config private/host-control.json --token-file secrets/local-training.token --apply
```

首条命令只检查。可指定 `--url http://127.0.0.1:18772/`、`--id local` 和 `--environment a3-ea`。固定资源的基础环境用 `--environment base`。检查或拒绝时不会写入新配置。再次运行同一配置会复用节点。节点冲突时先核对旧任务和连接，避免用相同 ID 指向另一项服务。

让空闲的 Next 控制端重新加载配置。已部署旧客户端的工作区可先使用节点默认环境。需要新的环境选择参数时，按 [Linux](LINUX-HOST.md) 或 [Windows](WINDOWS-HOST.md) 流程更新项目运行时，随后重新验证边界。导出的配置包不携带本机训练令牌，换电脑后单独接入。

## 提交和验收

在支持仓库 Skill 的 Agent 中调用 `$starport-local-gpu`，或让它阅读 [SKILL.md](../skills/starport-local-gpu/SKILL.md)。在隔离项目中使用计算 MCP 或以下命令。先把 [smoke.py](../skills/starport-local-gpu/scripts/smoke.py) 放到项目目录。

```sh
python3 /opt/starport/compute-client.py health
python3 /opt/starport/compute-client.py resources --node local
python3 /opt/starport/compute-client.py submit smoke.py --node local --gpus 1 --environment a3-ea --cpus 4 --memory-gib 8 --timeout 180
python3 /opt/starport/compute-client.py status JOB_ID
python3 /opt/starport/compute-client.py logs JOB_ID --cursor 0
python3 /opt/starport/compute-client.py download JOB_ID report.json report.json
```

本机任务必须明确指定节点和 1 张 GPU。仅支持 Python 单卡任务。已有的 `a3-ea` 按健康接口返回的 CPU 和内存范围接收任务，`base` 使用固定资源。项目内不接收宿主机目录、管理令牌、Shell 入口或远端挂载参数。任务 ID 绑定工作区和原节点。

通过 `compute_cancel` 或 `cancel JOB_ID` 取消自己的任务，待 `resources_released` 为真再提交下一项。控制台里的暂停只影响来自 Next 的新任务。服务端返回忙碌时，不要自动切换节点重放。日志按 UTF-8 字节游标读取，完成后下载任意已登记产物并核对哈希。
