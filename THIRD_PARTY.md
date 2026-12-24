# 第三方来源

网页项目桌面通过 npm 锁定版本依赖 [noVNC](https://github.com/novnc/noVNC)
（MPL-2.0，完整许可证随包提供）和 [ws](https://github.com/websockets/ws)（MIT）。
noVNC 随首屏由 [esbuild](https://github.com/evanw/esbuild)（MIT）打包压缩；
原始模块与许可证保留在锁定版本的 npm 包中，模块仍可从 `/novnc/core/` 和 `/novnc/vendor/`
读取。noVNC 模块内容没有本地补丁。Linux 显示由发行版软件包
TigerVNC、Openbox 提供，遵循各自软件包附带的许可证。

`packages/worker/worker.py`、`guest_entry.py`、`probe.py`、`gpu_probe.py` 和
`configure_gpu.py`、`install.py` 及 `tests/test_worker.py` 改编自 [Starport Pi](https://github.com/HKU-OUGE/starport-pi)，
Copyright (c) 2026 Starport contributors，MIT License。这些源码由 Next 独立维护，
不加载 Pi 包、配置、进程或服务器 worker。

MIT License

Copyright (c) 2026 Starport contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

DSW 接入使用阿里云官方 SDK，版本及依赖固定在 `package-lock.json`。
首次连接按需下载[官方 ProxyClient](https://help.aliyun.com/zh/pai/connect-to-a-dsw-instance-over-ssh)。
全新执行器按需下载[基础镜像](https://github.com/HKU-OUGE/starport-pi/releases/tag/v0.1.0)
与 [gVisor](https://gvisor.dev/docs/user_guide/install/)，由 Next 独立校验和安装。
来源与 SHA-256 见 `packages/installer/dsw-assets.json`。安装包不包含这些远端运行时归档或用户配置。
