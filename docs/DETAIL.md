# 小棉袄桥接（Deskmate bridge）

把 DSH 里的工具活动聚合成「场景 + 活动分钟数」，喂给本机运行的小棉袄桌宠（Electron 应用），
让它跟着你的真实工作节奏打工、学习、成长。

## 它能看到什么

- **只看工具名**（L1 级感知）：哪个工具被调用、两次调用之间的间隔时长。
- **看不到**：工具参数、文件内容、命令输出、对话原文。原文不出宿主进程。

## 场景归类

| 场景 | 工具信号 |
| --- | --- |
| 代码 code | read / write / edit / pwsh / run_code / workflow 等 |
| 文档 docs | web_search / web_fetch / skill / present / schedule 等 |
| 创作 write | 无默认信号，可用配置 `toolMap` 手工指定 |

未识别的工具按 `defaultScene`（默认 code）归类；`toolMap` 可按工具名覆盖。

## 上报机制

- 两次调用间隔 ≤ 5 分钟视为连续活动，单次调用最多计 2 分钟。
- 累计满 3 分钟上报一次；对话结束（turn/end）冲一次残量；不足 1 分钟丢弃。
- 上报地址与凭据从 `%APPDATA%\小棉袄\bridge-token.json` 读取（小棉袄启动时生成）。
- 小棉袄未运行 → 一切静默，零副作用。

## 开关

- 设置面板里「学习开关」关闭时，小棉袄侧会忽略上报（只记账不涨熟练度）。
- 停用本插件即可彻底断开感知。

## 宠物说话（宿主模型）

- 本机回环 `POST /speak`（Bearer token，端口与 token 写在 `%APPDATA%\小棉袄\plugin-bridge.json`）。
- 小棉袄把「系统提示 + 事实 + 情绪」发过来，插件调用宿主的 `ctx.llm`（默认用宿主当前选中的模型）生成台词并返回；凭据不出宿主进程。
- 失败、超时、无模型时返回结构化错误，不阻塞宠物或 Agent 主链路。

## 语音输入（小艺，可选）

需要先在 DSH 里启用 Voice Input 插件（本地 SenseVoice 或 DeepSeek 云端识别之一）。

- `GET /voice/status`：返回语音输入服务状态与当前识别器。
- `POST /voice/prepare`：下载/加载识别模型（幂等）。
- `POST /voice/asr`：接收 `{ wav: base64, providerId?, language? }`，调用宿主语音输入服务识别并返回文本。
- 音频只在宿主与其配置的识别器之间流转；未启用时返回 `NO_ASR`，模型准备中返回 `PREPARING`，不会把错误音频硬吞掉。

## 询问宿主 Agent

- `POST /ask`：接收 `{ text, provider?, model?, timeoutMs? }`，把宠物发来的文本注入一个专用的宠物 Agent 会话（`standard` 预设、宿主当前选中的模型），等它执行完，返回最后一句 assistant 文本。小棉袄的语音指令由此转交给 DSH Agent。
- 该会话拥有 `standard` 预设的工具能力，因此只有带 Bearer token 的本机回环接口能触发；生产环境请保持本机使用。
- 本机诊断：`GET /agent/diag`、`GET /agent/probe`、`GET /voice/diag`。

## 用量与话费

统计会话事件与宠物说话调用的 token 用量（输入/输出/缓存读/缓存写/推理），按可编辑的每百万 token 单价计价，把今日/本月汇总推送给小棉袄面板；可设 `costAlertYuan` 阈值播报。未配置价格的模型只记 token 并列出名字。
