# 2FA 授权登录 Worker

官方 Codex Proxy RS 镜像和账号结构保持不变，Worker 按官方内部账号 ID 关联保存登录信息。

## 使用

- 批量 2FA 授权成功后，邮箱、密码、TOTP 密钥通过 AES-256-GCM 加密保存
- 账号状态表提供凭据查看、重新授权和删除图标；删除会删除整个 RS 账号及保存的登录信息
- 每次执行创建新的官方 OAuth 流程，绑定原账号 ID；完成时不提交账号设置，保留分组、权重、并发和代理
- OAuth 授权页使用 Worker 所在环境的网络；账号出站代理仅用于服务端 OAuth 交换及业务请求
- 历史账号可补录单行 `邮箱----密码----2FA密钥`，邮箱须与原账号一致，授权成功后保存
- 凭据弹窗默认隐藏密码、TOTP、动态码和 Refresh Token，仅在显式查看时读取
- 授权任务默认 2 并发，可选 1 至 5；导入时可多选账号分组
- 无进展或人工操作默认 30 秒后跳过当前账号，可设置 5 至 600 秒；截图轮询不延长超时
- 开启后台 401 恢复后，RS 原生维护任务在页面关闭后仍持续运行，不依赖管理员会话
- 只对凭据失效或过期的启用账号执行恢复，同一凭据版本最多 3 次，失败后延长冷却；提交结果不明时需人工确认
- 不绕过人工验证；前台并行任务可选择等待验证的账号进行手动接管
- 官方导入成功但本地保存失败时，显示授权成功及补录提示，不重复导入

## 持久化与部署

数据目录 `/opt/cpr-twofa/data/credentials` 独立于发布目录，以读写方式挂载。
密钥 `/opt/cpr-twofa/secrets/twofa-key` 是单独只读挂载的 32 字节随机文件。
目录权限为 0700，记录为 0600，密钥为 0400，仅容器运行用户和主机管理员可读。
密钥或校验数据不匹配时拒绝启动，不能删除密钥以尝试修复。

已有部署的增量更新只需构建 Worker、运行 `ops/provision-vault.sh` 并重建 Worker 容器，然后发布前端产物。
`provision-vault.sh` 仅在空数据目录且没有密钥时首次生成密钥；不会覆盖已有密钥。
回滚只还原 Worker 和前端，不运行旧版 `rollback.sh`，避免回退官方服务版本。
备份须保留加密数据及对应密钥，并分开保管、限制权限；仅备份加密文件无法恢复登录信息。
不要将密钥、解密数据、真实凭据或包含凭据的请求转储放入源码、日志或截图。

插件账号状态表的删除操作先记录待清理标记，再删除官方 RS 账号及对应的已保存信息。若删除 RS 账号后清理凭据失败，Worker 重启后读取账号状态时仍会重试清理；若从其他工具删除账号，Worker 下次访问该账号遇到官方 404 会清理对应记录。
重新授权时重新读取官方账号及代理。官方只暴露脱敏代理端点，不能唯一匹配已保存代理或缺少认证映射时，拒绝猜测并提示使用授权链接。
只保存导入成功的记录，不保存失败账号；旧版本没有保存的信息无法自动恢复。

## 接口

以下管理接口沿用管理员会话、同源检查和 `X-CPR-TwoFA: 1`。只有显式凭据查看接口返回密码、TOTP 和当前账号 Refresh Token，所有响应禁止缓存。

| 接口 | 用途 |
| --- | --- |
| `GET /api/admin/twofa/accounts/:accountId` | 返回 `saved` 与 `updatedAt` |
| `GET /api/admin/twofa/accounts/:accountId/credentials/view` | 显式查看单个账号凭据及动态码 |
| `GET /api/admin/twofa/groups` | 分页读取启用的导入分组选项 |
| `GET /api/admin/twofa/automation` | 不含秘密的后台设置和运行状态 |
| `POST /api/admin/twofa/accounts/:accountId/reauthorize` | `submissionId` 必填，`text` 可选；省略时使用已保存信息 |
| `DELETE /api/admin/twofa/accounts/:accountId` | 清除已保存信息，目标正在重新授权时拒绝 |
| `DELETE /api/admin/twofa/accounts/:accountId/delete` | 删除官方 RS 账号及对应已保存信息，目标正在重新授权时拒绝 |

新导入与重新授权均返回现有任务类型，成功项增加 `credentialsSaved`。
任务受管理员会话隔离，同一账号不能同时运行多个重新授权任务。

后台服务通过独立的私有绑定令牌调用 `/internal/twofa/automation/`，令牌不能访问管理员账号接口。OAuth 授权码只领取一次；RS 宿主通过原账号代理完成令牌交换，并校验凭据版本及账号身份。浏览器总并发上限为 5，前台与后台共享容量。

## 验证

Worker 执行 `npm test`；前端执行 `npm run lint` 与 `npm run build`。
构建前端后，在 Worker 目录执行 `node --test test/plugin-ui.e2e.mjs` 检查插件交互、桌面及窄屏。
测试全部使用虚构凭据，模拟 OAuth 通过不等同于真实 OpenAI 账号可用。
