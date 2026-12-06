# AgentRemote · Agent 遥控台

> 用手机远程指挥电脑上的 AI Agent。**不是远程桌面，是发微信一样下命令。**

电脑上的 Agent 在跑长任务时，你总得守在旁边。AgentRemote 把 dsh（DeepSeek Harness）接到手机上：你在微信一样的聊天界面里下命令，Agent 在电脑上执行，每一步做了什么实时回传到手机；要审批的地方手机弹按钮；生成的报告直接回传预览。

手机端不是截屏放大，是**原生聊天界面** —— 文字气泡、语音条、文件卡片、工具调用步骤，都能看清。

<br>

## 它长什么样

```
┌─────────────────────────┐        ┌──────────────────────────────┐
│  🐳 手机 App（QQ 的角色）  │        │  💻 agent/index.js（传输桥）    │
│  聊天 / 文件 / 屏幕遥控    │◄──WS──►│  鉴权、任务路由、事件广播       │
└─────────────────────────┘        └──────────────┬───────────────┘
                                                   │ WS
                                    ┌──────────────▼───────────────┐
                                    │  🔌 dsh 插件（QQBot 的角色）    │
                                    │  转成 Agent 任务、回传事件      │
                                    └──────────────┬───────────────┘
                                                   │ ctx.agents / session/event
                                    ┌──────────────▼───────────────┐
                                    │  🤖 dsh Agent（干活的）        │
                                    └──────────────────────────────┘
```

**不自己配模型、不自己存 API key** —— 插件复用 dsh 宿主已经登录好的模型，你在 QQ 里能用的模型这里就能用。

<br>

## 功能

**指挥 Agent**

- 下达任务、流式看回复、Markdown / 代码块 / 表格 / JSON 高亮渲染
- **执行过程可见**：Agent 每调用一个工具（读文件、跑命令、改代码）都在聊天里变成一条可折叠的步骤卡
- **审批闭环**：Agent 请求确认时手机弹卡片，点批准 / 拒绝，结果回传 dsh
- **文件交付**：Agent 生成的文件自动回传，手机上可直接预览或下载
- 模型切换、任务历史（本地 300 条）、消息搜索、时间分组、未读角标、深浅主题

**屏幕遥控（可选）**

- 电脑画面串流到手机，H.264 硬编码（NVENC / QSV / libx264 自动探测），WebRTC 优先、HTTP 兜底
- **鼠标放大镜**：手指按在画面上，旁边浮出鼠标周围放大后的视图，小屏点网页按钮不再点偏
- 触控板操作：单指移动、轻点左键、双指右键、双指滚动、拖拽、键盘与中文输入
- 电脑声音回传、**隐私黑屏**（电脑盖黑幕，手机照常看）

**语音**

- 回复是 QQ 式语音气泡，点一下用腾讯云 TTS 念出来（可关，默认不自动念）
- 长回复自动按标点分段合成，时长按真实音频计算

<br>

## 快速开始

**前提**：电脑上 dsh 已经能用（能在里面正常对话）。这个项目不提供 AI 能力，只是把电脑上的 AI 接到手机上。

### 1. 装手机 App

把 `android-app/AgentRemote.apk` 传到安卓手机安装（提示未知来源，允许即可）。也可以不装 App，直接用手机浏览器打开电脑地址。

### 2. 装 dsh 插件

把 `dsh-plugin/lib/index.js` 复制成**实体目录**（不要用软链接，冷启动会失败）：

```
~/.dsh/profiles/web/node_modules/im-remotepc/lib/index.js
```

在 `~/.dsh/profiles/web/cordis.patch.yml` 里加上：

```yaml
- id: im-remotepc
  config:
    bridgeUrl: "ws://127.0.0.1:8787/ws"
    token: "自己设一个随机串"      # 必须 = 启动时的 BRIDGE_TOKEN
    cwd: "改成你自己的项目目录"     # Agent 的工作目录
```

### 3. 启动电脑端

```bash
npm install
npm start          # 或 Windows 下双击 启动.bat
```

启动时设置三个东西（`启动.bat` 会逐项提示）：

| 变量 | 作用 |
|---|---|
| `PIN` | 手机配对码，6 位数字 |
| `ALLOW_ROOTS` | 手机可访问的目录，`*` = 整台电脑 |
| `BRIDGE_TOKEN` | 插件连过来的凭据，必须和插件配置里的 `token` 一致 |

看到控制台打印 `dsh 桥接已连接` 就通了。

### 4. 手机连上

同一 Wi-Fi 下，`ipconfig` 查到电脑 IPv4 地址，App 里填 `http://192.168.1.102:8787`，输入配对码。

详细图文步骤见 [快速开始.md](快速开始.md)，完整功能说明见 [使用说明.md](使用说明.md)。

<br>

## 测试

```bash
npm test           # 单元 + 集成（input / fs / tts / agent-server / plugin）
npm run test:ui    # 无头 Edge 跑真实页面的 UI 测试
npm run test:all   # 全量，192 项
```

UI 测试用 Edge 的 `--remote-debugging-port` 直接走 CDP，不依赖 puppeteer。

<br>

## 项目结构

```
agent/          电脑端服务：HTTP/WS、鉴权、文件、屏幕串流、音频、输入注入、TTS
  index.js        入口与路由
  fs.js           路径沙箱（realpath 防越权）、目录浏览、文件名搜索
  media.js        抓屏 + H.264 编码 + WebRTC 推流
  input.js        触控/键盘注入（DPI 坐标换算）
  privacy.js      隐私黑屏
  audio.js        系统声音采集
  tts.js          腾讯云 TTS（TC3 签名，长文本分段）
client/         手机端页面：零依赖原生 JS
  index.html      聊天界面、富文本渲染、主题、历史、搜索
  screen.js       屏幕遥控与鼠标放大镜
  audio.js        电脑声音播放
dsh-plugin/     dsh 插件：把手机任务转成 Agent 任务，把事件回传
android-app/    Android WebView 壳（只做外壳，UI 全在 client/，改 UI 不用重打包）
test/           单元、集成、UI 自动化测试
tools/pack.ps1  打一个可以直接发给别人的 zip
```

<br>

## 已知限制

- **Windows 专用**。抓屏、输入注入、音频采集都走 Windows API。
- **局域网优先**。公网穿透要自己配 `frp/` 下的示例配置。
- **帧率受系统抓屏栈限制**。Windows 上实测约 34–82 fps，4K 高帧率取决于机器。
- **语音朗读需要腾讯云 TTS 密钥**（`TC_SECRET_ID` / `TC_SECRET_KEY` 写进 `.env`）。不配不影响文字回复。
- **一台手机对应一个会话**。个人单机场景，不做多设备并发。

<br>

## 安全

- 手机用 PIN 换一次性 token，配对失败 5 次锁定 60 秒
- 文件访问经 `realpath` 校验，junction / 软链接不能跳出授权目录；敏感路径有黑名单
- 屏幕与输入只在手机主动续约期间有效，断线自动释放
- **不要把 `.env`、`debug.jks` 提交进仓库**（`.gitignore` 已排除）

<br>

## License

[MIT](LICENSE)
