# 把已有阿里云 DSW 加入计算服务器

在**控制端**调用 `$starport-dsw`，告诉它凭证文件位置和要接入的实例。可以这样说：

> 用 $starport-dsw 读取我指定的凭证文件路径，先列出可用实例。把我选中的实例接入 Next，分配 4 核、8 GiB，仅 CPU。保持现有工作区和任务不变。

控制端使用阿里云 SDK 查询实例，通过 ProxyClient 和 SSH 与隔离执行器通信。项目只使用计算工具。无需开放公网 SSH。支持已有 Linux x86_64 实例，要求可使用 Python 3.9+、SSH 端口转发、用户命名空间和 gVisor。工具不创建、启动、停止实例或改配。测试会占用选定实例少量算力及存储。

## 第一次连接

1. 在 Next 面板选好受控出口。在控制端准备 OpenSSH，使用最小权限的 RAM 身份。按需授权查询实例列表、实例详情和 ProxyClient 连接，核对工作空间权限。[实例 API](https://help.aliyun.com/en/pai/developer-reference/api-pai-dsw-2022-01-01-overview) · [ProxyClient 与 SSH](https://help.aliyun.com/zh/pai/connect-to-a-dsw-instance-over-ssh)
2. 把凭证放在 Git 和项目目录外。支持 JSON、阿里云 CLI 配置、单行数据的 CSV、ProxyClient 配置或逐行 `AccessKeyId=…`、`AccessKeySecret=…`、`RegionId=…`，可带 `SecurityToken`。Linux、macOS 使用当前用户独占文件（0600）和私有配置目录（0700），Windows 使用当前用户私有目录。地域缺失时补 `--region`。不要把密钥写入命令行。
3. AccessKey 验证云端身份，SSH 还需要用户密钥和可信主机公钥。已有材料可直接指定路径，主机公钥文件须为一行 OpenSSH 公钥（如 `ssh-ed25519 AAAA…`）。如果没有，按下文生成。只信任经过 DSW 控制台或管理员核对的主机公钥。

## 只读查询

在安装根目录打开终端。Linux 和 Windows 示例分别为：

```sh
./runtime/bin/node app/scripts/configure-dsw.mjs --credentials-file "$HOME/private/cloud.ini"
```

```powershell
.\runtime\node.exe .\app\scripts\configure-dsw.mjs --credentials-file "$HOME\private\cloud.ini"
```

源码版在仓库根目录执行 `node scripts/configure-dsw.mjs`。以下示例用源码版，安装版替换前两个参数。工具返回短编号、状态和资源，不输出云端原始响应。可按 `--name`、`--ref` 或真实的 `--instance` 精确选择。多账号加 `--profile`。默认查询所有资源组，必要时指定 `--workspace`。

## 准备 SSH（已有密钥可跳过）

```sh
node scripts/configure-dsw.mjs --config CONFIG --id dsw-1 --prepare-key
```

在配置文件旁的 `dsw-trust/dsw-1/` 找到 `id_ed25519.pub`。将这一行公钥加入目标用户的 DSW SSH 授权列表，保留其他公钥。私钥 `id_ed25519` 留在控制端。用可信的 DSW 网页终端执行 `cat /etc/ssh/ssh_host_ed25519_key.pub`，将输出保存为同一目录下的 `host.pub`。使用其他 SSH 用户时加 `--user`，默认使用实例中的 root。授权密钥需支持非交互式连接。

## 自动配置和验收

```sh
node scripts/configure-dsw.mjs --credentials-file FILE --config CONFIG --ref REF --id dsw-1 --install-worker --cpus 4 --memory-gib 8 --apply
```

- `CONFIG` 是现有私有 `host-control.json`。自备 SSH 材料加 `--identity KEY --host-key-file HOST_PUB`。仅接入已核准的空闲 Next 执行器时用 `--reuse-worker` 替换 `--install-worker`。不覆盖其他安装，不接管已有出口。
- 默认 4 核、8 GiB、1 个并发任务、CPU 模式，按实例规格收紧。GPU 示例可追加 `--gpu-indices 0,1 --parallel 2`，限已独立分配的设备。实际准入取健康上限与设置值中的较小值。与其他服务共用硬件时须自行划分设备，避免重复预留。
- 工具校验下载摘要、检查 SSH、按需安装，使用受控隧道跑隔离、网络和结果回收检查，GPU 模式额外抽测一张卡。验收通过才写入 `computeNodes`。节点配置、普通任务令牌、ProxyClient 凭证副本、专用 SSH 材料和验收记录在控制端私有目录，导出含凭据的加密配置前请核对接收人。
- 在工作区和任务空闲时按[服务管理](SERVICES.md)重新加载该安装的守护和面板。未使用守护时，可在单独终端运行 `node scripts/start-worker-compute.mjs --config private/worker-dsw-1.json`。查看[多服务器](MULTI-SERVER.md)，确认节点在线且接单。若要使用已有 Python 依赖，请再按[只读依赖](DEPENDENCIES.md)登记。

## 失败处理

身份、密钥、节点绑定、白名单或网络验证失败时不会开放节点。使用同一别名和相同参数再次运行会先检查收据。已登记返回 `changed: false`，它表示配置一致，实时状态以面板为准。出现 `dsw_probe_outcome_unknown_check_ledger` 时在控制端检查 `dsw/别名/acceptance/jobs.json` 及远端记录，确认旧任务状态和资源释放后再处理。不要通过删除账本、换别名或关闭 SSH 主机校验重试。凭证轮换先核对历史任务、节点归属与连接绑定，不自动替换已登记身份。
