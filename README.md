# deskmate-bridge

English | [中文](#中文)

A DeepSeek Harness plugin that connects DSH to the **Deskmate desktop pet**（小棉袄，a downloadable Windows desktop pet）.

## What it does

1. **Tool-activity awareness（L1）** — aggregates which tools the agent used into scene summaries (`code` / `docs` / `write`) and posts minutes to the pet over localhost. Only tool **names** and durations are read; tool parameters and conversation content never leave the host process.
2. **Pet speech（Phase 3）** — exposes a localhost `POST /speak` endpoint (Bearer token, token file written to `%APPDATA%\小棉袄\plugin-bridge.json`). The pet posts facts + mood; this plugin calls the **host model** (`ctx.llm`, purpose-tagged) and returns one line of pet dialogue. Credentials stay inside DSH.
3. **Pet lifecycle** — every 2 minutes: heartbeat + health check; if the pet's HTTP bridge is unreachable it re-launches the pet recorded in `bridge-token.json` (via `explorer.exe` on Windows). If the pet was never installed, it can bootstrap-install from a configured release URL and start it.
4. **Usage & cost meter** — counts per-call token usage (input / output / cache-read / cache-write / reasoning) across **all providers and models** from session events plus the pet's own speak calls, prices them with an editable per-1M-token price table (`provider/model` exact → model → `provider/*`), and pushes a daily/monthly summary to the pet's settings panel. Unpriced models count tokens without cost and are listed so you know what to add. Optional daily-cost alert spoken by the pet (`costAlertYuan`).
5. **Voice input（小艺）** — localhost `GET /voice/status`, `POST /voice/prepare` and `POST /voice/asr` delegate speech-to-text to DSH's **Voice Input** plugin when it is enabled. The pet records the audio; recognition runs inside DSH (local SenseVoice or the host's configured provider) and the recognized text is returned to the pet's command layer, so no audio goes anywhere else. Providers that are not ready return a structured status instead of failing silently.
6. **Ask the host agent** — `POST /ask` sends pet-originated text (from voice input or the pet UI) to a dedicated pet agent session (`standard` preset, host-selected model), waits for it to finish, and returns the final assistant reply. This lets the pet act as a voice front-end for DSH. Local diagnostics: `GET /agent/diag`, `GET /agent/probe`, `GET /voice/diag` (all behind the same loopback Bearer token as `/speak`).
7. **Fail-safe by contract** — every pet-facing call is best-effort and silent on failure. The plugin never blocks the DSH host or the agent loop.

## Install

In DSH (desktop or `dsh web`): **Plugins → Add plugin**, enter `deskmate-bridge`, install, enable.

Then install the pet itself: <https://github.com/508729728qq/xiaomianao/releases/latest/download/xiaomianao-Setup-0.1.0.exe>
（or let this plugin bootstrap-install it automatically on first launch.）

## Configuration

All keys optional（Config schema in the plugin settings page）:

| Key | Default | Meaning |
|---|---|---|
| `endpoint` | auto | Pet bridge address override |
| `tokenPath` | auto | Path to `bridge-token.json` |
| `defaultScene` | `code` | Scene for unrecognized tools |
| `toolMap` | `{}` | Manual tool → scene overrides |
| `minFlushMinutes` | `3` | Accumulated minutes before reporting |
| `activeGapMs` | `300000` | Idle gap that resets the activity bucket |
| `capPerCallMs` | `120000` | Max minutes counted per tool call |
| `meter` | `true` | Enable usage & cost metering |
| `prices` | `{}` | Price table, 元/1M tokens. Keys: `provider/model`, bare `model`, or `provider/*`. Values: `{input, output, cacheRead, cacheWrite, reasoning}` |
| `costPushMs` | `60000` | How often the cost summary is pushed to the pet |
| `costAlertYuan` | `0` | When today's cost crosses this, the pet says it once（0 = off） |

## Privacy

- Reads tool **names only** — never arguments, results, or conversation text.
- Speak requests contain pet state facts composed by the pet itself, not chat content.
- The speak listener binds `127.0.0.1` with a random Bearer token; the token file sits in the pet's own data directory.
- Voice input audio is sent only to the Voice Input provider selected inside DSH (e.g. the local SenseVoice model or DeepSeek cloud ASR), and the recognized text comes back to the pet over localhost.
- `/ask` deliberately feeds the pet's text into a DSH agent session with the standard preset, so that session can use the host's normal tools. Only the localhost Bearer-token endpoint can trigger it.

## 中文

把 DeepSeek Harness 接入桌面宠物「小棉袄」（独立 Windows 桌宠程序）的桥接插件：

1. **工具活动感知（L1）**：只聚合「用了哪些工具、合计多少分钟」（code/docs/write 三类），上报给宠物切换上班/学习状态。不读取工具参数、结果或对话原文。
2. **宠物说话（Phase 3）**：本机 `POST /speak` 接口（Bearer token）。宠物把「事实+情绪」发过来，本插件调用**宿主模型**生成一句台词返回——凭据不出宿主进程。
3. **宠物保活**：每 2 分钟心跳巡检，宠物失联自动拉起；本机没装过宠物时可按配置的发布地址自举下载安装。
4. **用量与话费**：统计每次调用的 token 用量（输入/输出/缓存读/缓存写/推理），覆盖**所有厂商与模型**（会话事件 + 宠物说话调用），按可编辑的「每百万 token 单价」计价，把今日/本月汇总推送到小棉袄设置面板。未配置价格的模型只记 token 并列出名字提醒你补价；可设每日话费播报阈值（`costAlertYuan`）。
5. **语音输入（小艺）**：本机 `GET /voice/status`、`POST /voice/prepare`、`POST /voice/asr` 在启用宿主 **Voice Input** 插件后承接语音转文字——小棉袄录下的音频只在宿主内按 DSH 里配置的识别器（本地 SenseVoice 或 DeepSeek 云端）识别，返回文本给宠物的指令层，不把音频发去别处；模型尚未就绪时返回结构化状态。
6. **询问宿主 Agent**：`POST /ask` 把宠物发来的文本（来自语音输入或宠物界面）注入专用的宠物 Agent 会话（`standard` 预设、宿主当前选中的模型），等它执行完并返回最后一句回答，让小棉袄可以作为 DSH 的语音入口。本机诊断：`GET /agent/diag`、`GET /agent/probe`、`GET /voice/diag`（与 `/speak` 同一个本机回环 Bearer token）。
7. **失败静默**：所有对宠物的调用都是尽力而为，绝不阻塞 DSH 宿主与 Agent 主链路。

## 安装

DSH 里：**插件 → 添加插件**，输入 `deskmate-bridge`，安装并启用。

宠物本体下载：<https://github.com/508729728qq/xiaomianao/releases/latest/download/xiaomianao-Setup-0.1.0.exe>
（也可以不手动装：插件首次启动会按默认发布地址自动下载安装。）

## 隐私

- 只读工具**名称**与时长，不碰参数、结果、对话原文。
- speak 请求内容是宠物自己组织的事实与情绪，不含聊天记录。
- speak 监听只绑 `127.0.0.1`，随机 Bearer token，token 文件放在宠物自己的数据目录。
- 语音输入的音频只发往 DSH 里选定的 Voice Input 识别器（例如本地 SenseVoice 模型或 DeepSeek 云端 ASR），识别文本经本机回环返回宠物。
- `/ask` 会把宠物发来的文本送进 DSH 的专用 Agent 会话并使用标准预设，因此该会话可以调用宿主正常工具；只有带 token 的本机接口能触发。

## License

MIT
