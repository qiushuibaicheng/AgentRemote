# Doublecheck spec

## Goal
清掉 AGENT-WORKSPACE/05-缺陷诊断与演进方向.md 登记的 36 条缺陷（P0→P1→P2→P3），再把手机端界面交互打磨到微信/QQ 这类成熟 IM 的水准，全过程有自动化测试与本机验证证据。

## Scope
IN：agent/（含拆分出可测模块）、dsh-plugin/lib/index.js、client/（index.html/screen.js/audio.js）、android-app/（MainActivity/BackgroundConnection 可重构）、test/（新增测试）。OUT：frp 公网配置、鸿蒙、模型 API 配置、debug.jks、APK 签名策略变更。

## Acceptance criteria
【Bug 修复】1. B01：向 8787 发畸形 upgrade 请求（如 `GET //[ HTTP/1.1`）后进程存活且返回 4xx；有自动化测试覆盖。2. B02：授权目录内建 junction 指向外部，`/api/fs/read` 返回 403；目录内正常读取仍 200；有测试。3. B03/B04：连发两条任务，两条各自收到正确 done 不串台；空闲会话能被回收；有测试。4. B05：同任务连续两次审批，两个 Promise 都能 resolve；有测试。5. B06：配置缺省时插件仍能连默认地址；有测试。6. B07：点「复制路径」出现「已复制」提示且只复制一次。7. P1/P2/P3 逐条修复并在操作日志登记。
【UI】8. 消息气泡、输入栏、长按菜单、下拉刷新、骨架屏、深色模式等交互细节达到微信/QQ 水准。9. 前端改动在手机 WebView 上真实可用（不依赖 APK 重打包的项）。
【验证】10. `node --test` 全绿；每阶段重启服务后 `/` 返回 200；插件改动同步到 ~/.dsh/profiles/web 并重启 dsh 后桥接正常。

## Failure modes
- 若某修复导致既有测试转红：立即回退该处，不得为了绿而改测试断言。
- 若 junction 检测在某些 Windows 版本不可用：降级为「跳过符号链接目录并提示」，不得静默放行。
- 若改插件后桥接断开：先确认 ~/.dsh/profiles/web/node_modules/im-remotepc 是实体副本且 SHA 与源码一致，再重启 dsh。
- 若前端改动在 WebView 上不生效：确认 agent 托管的是 client/ 最新文件（no-store），必要时重启 agent。
- 若 UI 改动破坏了既有交互（如输入栏位置、语音气泡）：以 04-约束与踩坑.md 的交互约束为准，不得回退到顶部输入框。
- 若重新打包 APK 导致签名指纹不一致：停止并报告，不得强行覆盖安装。

## Priorities
正确性 > 稳定性 > 安全性 > 交互体验 > 代码整洁。修 bug 阶段以「不破坏既有能力」为第一约束；UI 阶段以「真实手机可用」为第一约束。可选的打磨项（动画、微交互）在核心交互稳定后再做。

## Non-goals
不要：引入新的重型依赖（React/Vue 等前端框架、ORM 等）；把输入框移回顶部；恢复鸿蒙版本；配置模型 API key；把过程提示发回手机；删除 debug.jks；动 frp 配置做公网穿透；用「看起来更好」替代可验证的交互改进。
