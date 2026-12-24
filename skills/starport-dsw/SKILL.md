---
name: starport-dsw
description: 在可信控制端从用户指定的阿里云 AccessKey 或 STS 文件发现已有 PAI DSW 实例，配置 ProxyClient、SSH 和 Starport Next 隔离计算节点，验证网络、日志及产物。用于新增或核对 DSW，不能在项目沙盒内读取云凭据。
---

# 接入已有 DSW

只在用户确认的控制端使用。先找到 Starport Next 的 `scripts/configure-dsw.mjs`。源码版用 Node.js 22+；安装版在安装根目录用 `runtime/bin/node`（Windows 用 `runtime\node.exe`）执行 `app/scripts/configure-dsw.mjs`，配置是 `private/host-control.json`。路径含空格时按当前 shell 引用。源码版见 `docs/DSW.md`，安装版见 `app/docs/DSW.md`，后续服务指引同样加 `app/` 前缀。

## 发现与选择

- 用户提供凭证文件的位置。若只给文件夹，只查看该目录文件名和类型，唯一明确候选可直接使用，多个候选让用户指定。把路径作为 `--credentials-file` 传给助手，不用工具打开文件或输出内容。不要将凭据、私钥或完整调试日志带入聊天、项目和 Git。禁止使用模型工作区的文件作为管理凭证。
- 先执行 `node scripts/configure-dsw.mjs --credentials-file FILE`。默认只读。文件未指定地域时补 `--region`，多账号可补 `--profile`，有工作空间限制可补 `--workspace`。未列出实例时用已知真实 `--instance` 精确核对。物理节点、SSH 别名不可当作实例 ID。
- 用户已指定名称时用 `--name`。若多个可选实例且目标不明，给出短编号、状态和资源让用户选择，再用 `--ref` 固定目标。若用户要求配置且唯一运行实例符合要求，可直接使用其短编号。只读请求到此结束。

## 接入与验收

1. 核对 Next 配置和已选受控出口。每个实例用独立 `--id`，默认 `dsw-1`。优先使用已获授权的 SSH 私钥和经独立核对的服务器公钥路径（`--identity`、`--host-key-file`）。缺密钥时可用 `--prepare-key --config CONFIG --id ALIAS` 生成专用密钥对，按指南帮助用户在 DSW 终端登记公钥和核实主机公钥。不得自动接受未核实的指纹。
2. 目标与权限明确后，在查询命令上追加 `--config CONFIG --id ALIAS --apply`。选择器只留一个，已有 `--instance` 直接保留，有短编号优先用 `--ref REF` 替换 `--name`。新执行器用 `--install-worker`，确认可以接管的已有空闲 Next 执行器用 `--reuse-worker`。不修改实例规格或其他服务。使用用户批准的 CPU、内存和并发预算。默认 CPU，只有明确分配 GPU 时传 `--gpu-indices`，不能用空闲显存代替授权。
3. 检查返回的实际资源、隔离验证、日志、产物和释放结果。只返回历史收据时重新查询面板；验收仅测至多一张卡。结果未知先核查同一节点的安装收据、任务和锁，禁止换节点或重发任务。不得回退到宿主执行或直连。
4. 按 `docs/SERVICES.md` 在该部署空闲时重新加载控制端与计算服务。保留原启动偏好，现有任务不受影响。核对 `compute_health` 中指定节点已就绪并接单。分别报告已发现、已登记、已在线的状态，不能把配置写入当作在线。
