# im-remotepc — dsh 插件（Agent 遥控台桥接）

把 remote-pc-p0 手机客户端接到 dsh Agent。**责任分工仿照 QQ + QQbot**：

| 角色 | 对应 | 职责 |
|---|---|---|
| 手机 APK | QQ | 输入 / 展示，完全不感知 dsh |
| 本插件 | QQbot | 跑在 dsh 里，把任务转给 Agent，把事件回传手机 |
| agent/index.js | 传输桥 | 手机 WS ←→ 本插件 WS，转发任务与事件 |

## 工作方式

插件启动后作为 WS 客户端连到 `agent/index.js` 的 `/ws?role=dsh-bridge`，用独立凭据 `BRIDGE_TOKEN` 认证：

```
手机 → task → agent/index.js → (dsh-task) → 本插件 → ctx.agents.create/followup → dsh Agent
手机 ← log/approval/done ← agent/index.js ← (dsh-log/dsh-approval/dsh-done) ← 本插件 ← session/event
```

- `agent/index.js` 检测到桥在线时，**手机任务默认交给 dsh**，不再走演示适配器或 `AGENT_CMD`
- 桥断开时自动回落到原适配器，手机端无需任何改动
- 审批：dsh 的 `approval/request` → 手机审批卡 → 点按钮 → `allowed-once` / `rejected` 回给 dsh

## 配置（profile 的 cordis.patch.yml）

```yaml
- id: im-remotepc
  config:
    bridgeUrl: "ws://127.0.0.1:8787/ws"   # agent 地址（不要改，除非换了端口）
    token: "自己设一个随机串"              # 必须 = agent 的 BRIDGE_TOKEN 环境变量
    cwd: "改成你自己的项目目录"            # Agent 工作目录，例如 D:/tools/remote-pc
    showToolResults: true
    sessionIdleTimeout: 1800000
    deliverFiles: true   # Agent 生成的 md/json/txt 回传手机（默认开）
    maxFileKB: 1024      # 单文件回传上限，超过只回路径
```

> ⚠️ **`token` 和 `cwd` 必须改成自己的**。上面写的是示例值，照抄连不上。

**无需配置模型 / API key。** 插件启动时按「宿主 `agentDefaultModel` 服务 → 配置里的 `agent-default-model` → `settings.yaml` → 内置兜底」**实时**解析默认模型，并且每次建会话都重新读（曾因为缓存旧模型导致一路 429）。你在 QQ 里下命令能用，这里就能用。

## 安装到 dsh（关键步骤，漏了手机下命令没反应）

把 `lib/index.js` 复制成实体目录（**不要用 junction/软链**，冷启动会失败）：

```
~/.dsh/profiles/web/node_modules/im-remotepc/lib/index.js
```

然后在 `~/.dsh/profiles/web/cordis.patch.yml` 里加上面的配置块，重启 dsh。

## 启动

1. 启动 agent（带桥接凭据）——**推荐直接双击项目根目录的 `启动.bat`**，它会提示输入。
   也可以手动：
   ```bash
   cd <你的项目目录>
   PIN=886677 BRIDGE_TOKEN=<和上面 token 一致> ALLOW_ROOTS="*" PORT=8787 node agent/index.js
   ```
2. 启动 dsh：
   ```bash
   dsh web --no-open
   ```

看到控制台打印 `dsh 桥接已连接` 即表示插件接入成功。

> 早期文档写的 `--profile remotepc` 已废弃，**实际生效的是 `web` profile**。

## 端口 / 凭据

- agent WS：`8787`（与手机共用）
- 手机配对码：`PIN`（配对换 token，客户端用）
- 桥接凭据：`BRIDGE_TOKEN`（本插件用，**不是**配对码）

## 回传协议

| 桥消息 | 手机事件 | 说明 |
|---|---|---|
| `dsh-log` (`delta`) | `log` (`delta`) | 流式文本增量，客户端累积到同一气泡 |
| `dsh-log` (`final`) | `log` (`final`) | assistant/message 完整 Markdown 原文，替换流式气泡 |
| `dsh-file` | `file` | Agent 交付文件（text/base64/仅路径），手机端渲染或下载 |
| `dsh-approval` | `approval` | 审批请求，手机弹批准/拒绝 |
| `dsh-done` | `done` | turn/end 结束任务 |

## 已验证

- 插件 import + apply + 事件监听注册（含 deliverables/presented）
- WS 握手（双向确认）
- 任务闭环：task → followup → assistant/message 回传 → turn/end done
- 审批闭环：approval/request → 手机审批 → allowed-once
- 默认模型链解析（宿主服务 / settings.yaml / 兜底）
- 手机端零依赖 Markdown 渲染 + JSON 高亮 + XSS 转义 + 文件卡片

## 设计取舍

- **完成信号用 turn/end 事件，不用 `whenIdle()` 返回**：审批可能发生在 turn 末尾，过早发 done 会让 agent 丢弃随后到达的审批。另有 20 分钟超时兜底防事件漏发。
- **会话按单一手机复用**（key = `remotepc:phone`）：个人单机场景，一台手机对应一个 dsh 会话，空闲超时回收句柄但保留会话可 resume。
- **上下文文件作为文本附加**：手机勾选的文件路径拼进 prompt，Agent 用自身工具读取（受 `cwd` 沙箱约束）。
- **模型不自己配**：与 QQbot 同源，避免用户重复配置密钥；宿主默认模型变更即时生效。
