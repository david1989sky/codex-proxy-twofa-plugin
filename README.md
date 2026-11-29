# Codex Proxy RS 批量 2FA 插件

这个仓库把批量 2FA 导入、浏览器授权、人工验证接管和已保存账号重新授权整理为 Codex Proxy RS 插件。插件管理页运行在 RS 的 `/plugins` 页面中，授权浏览器由独立的 companion Worker 负责。

## 发布内容

每个 GitHub Release 包含：

- 面向 `x86_64-unknown-linux-gnu` 的 RS 插件安装包和 SHA-256 文件
- 固定摘要的 companion Worker 镜像清单
- companion Worker 安装、更新和回滚脚本

插件要求 Codex Proxy RS `>=3.58.0, <4.0.0`，使用进程协议 `7` 和管理能力 `2`。插件进程只接受本机或专用容器 HTTP Worker 地址，并通过 RS 管理会话转发请求；Worker 继续使用现有 AES-256-GCM 加密凭据目录和密钥挂载。

## 授权与账号

授权任务支持 1 至 5 个账号同时运行，默认 2 个，导入前可选择目标分组。无进展或人工操作超时默认 30 秒，可设置为 5 至 600 秒；超时只跳过当前账号，其他账号继续。人工验证需要手动处理，不会自动绕过。

账号状态表提供凭据查看、重新授权和删除图标。凭据仅在管理员显式打开弹窗时读取，默认隐藏，可单独显示或复制；关闭弹窗后清除页面中的凭据。删除会同时删除 RS 账号和插件保存的登录信息。

后台 401 恢复开启后，由 RS 插件维护任务持续检查，无需保持页面或管理员浏览器会话在线。仅处理已启用、凭据失效或过期且保存了匹配 2FA 信息的 OpenAI OAuth 账号，使用原账号代理交换令牌，以凭据版本校验替换原账号，不改变分组和调度设置。同一版本最多尝试 3 次，失败后逐次延长冷却；令牌提交结果不明确时停止自动重试，需人工确认。

后台配置和绑定记录保存在 RS 插件私有状态及 Worker 加密数据目录中，不保存管理员密码。停用插件后宿主停止维护心跳，Worker 会停止未完成的浏览器任务。插件包和 companion Worker 必须一起更新为同一发布版本。

## 本地检查

环境需要 Rust 1.99.1、Node.js 24 和 pnpm。执行：

```bash
pnpm --dir frontend install --frozen-lockfile
pnpm --dir frontend run typecheck
pnpm --dir frontend run lint
pnpm --dir frontend run build
npm --prefix worker ci --ignore-scripts --no-audit --no-fund
npm --prefix worker test
cargo +1.99.1 fmt --manifest-path backend/Cargo.toml -- --check
cargo +1.99.1 clippy --manifest-path backend/Cargo.toml --all-targets --all-features --locked -- -D warnings
cargo +1.99.1 test --manifest-path backend/Cargo.toml --locked
```

打包前安装与 RS v3.58.0 相同提交的 CLI：

```bash
cargo +1.99.1 install --locked --git https://github.com/zyycn/codex-proxy-rs.git \
  --rev 91d3b8cad88683aeaee161d6df455b03be48d0cd \
  codex-proxy-plugin-cli --root .tools
PLUGIN_CLI="$PWD/.tools/bin/cpr-plugin" bash scripts/package.sh
```

## 安装到 RS

1. 在 GitHub Release 下载与服务器平台匹配的插件归档和 `.sha256` 文件。
2. 在 RS 的「插件管理」上传归档，核对摘要并确认信任。
3. 先按 `docs/install.md` 安装固定摘要的 companion Worker。
4. 启用插件，确认 Worker 地址为 `http://cpr-twofa-worker:28082`，填入已核对的 Worker 镜像摘要。
5. 打开「批量 2FA 授权」页面，检查 Worker 状态并执行一次迁移标记确认。

插件安装代表信任插件进程。RS 插件机制不提供操作系统级沙箱；插件不会读取 PostgreSQL，也不会把密码、TOTP、密钥或真实截图提交到 GitHub。

详细更新、备份和回滚步骤见 [docs/install.md](docs/install.md)，迁移语义见 [docs/migration.md](docs/migration.md)。

## 可选宿主功能

RS 系统设置中的全局多代理指令属于独立宿主定制，默认关闭，可自定义子代理模型和并行建议上限。准确的 3.59.0 源码补丁及定制版本升级边界见 [host-integration/README.md](host-integration/README.md)；2FA 插件和 Worker 的更新不依赖该补丁。
