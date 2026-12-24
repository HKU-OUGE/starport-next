# Starport Next v0.3.0-beta.4

通过控制端 Agent 连接已有阿里云 DSW，也可以复用本机的隔离 GPU 训练服务。两个入口均支持查看任务状态、读取日志和下载结果。

| 安装包 | 使用方法 |
| --- | --- |
| Windows x64 · `.exe` | 双击打开安装向导，按需启用 WSL2 和 WSLg |
| Linux x64 · `.run` | 运行 `sh Starport-Next-0.3.0-beta.4-Linux-x64.run`，桌面使用 QEMU/KVM |

## 本版更新

- Windows 构建和依赖安装改用系统归档工具，避免不同版本的 PowerShell 解压模块冲突。
- [阿里云接入 Skill](https://github.com/HKU-OUGE/starport-next/blob/v0.3.0-beta.4/skills/starport-dsw/SKILL.md) 支持从凭证文件查询已有实例。准备好 SSH 私钥与可信主机公钥后，自动配置 ProxyClient，按需安装独立执行器，隔离和产物回收验收通过才登记节点。[操作指南](https://github.com/HKU-OUGE/starport-next/blob/v0.3.0-beta.4/docs/DSW.md)
- [本机 GPU Skill](https://github.com/HKU-OUGE/starport-next/blob/v0.3.0-beta.4/skills/starport-local-gpu/SKILL.md) 支持已有单卡隔离训练服务的 `base` 和 `a3-ea`。安装器更新与修复保留独立登记的计算节点。
- 会话支持图片粘贴、附件、受控网页搜索和阅读。修复临时目录路径兼容问题，更新 WebSocket 与 YAML 依赖。

## 安装和验证

使用 `SHA256SUMS.txt` 核对安装包。Windows 可运行 `Get-FileHash -Algorithm SHA256 .\Starport-Next-0.3.0-beta.4-Windows-x64.exe`，Linux 可运行 `sha256sum Starport-Next-0.3.0-beta.4-Linux-x64.run`。尚未进行商业代码签名。更新前请等本安装的项目和任务空闲。

本版为预发布版。安装程序自带 Node.js。DSW 接入另需 OpenSSH、已有的运行中实例和受控出口。默认只读查询，不创建或启动云资源。新接入流程使用临时 Linux 虚拟机实测 SSH、独立执行器、CPU、网络与产物回收，云端查询与 ProxyClient 在此测试中使用模拟端点。真实账号、GPU、驱动与目标机权限需要在接入时单独验收。
