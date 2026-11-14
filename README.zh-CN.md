# Bilibili Digest

[English](README.md) | [简体中文](README.zh-CN.md)

把每个 B 站视频变成一份可以深入学习的资料。Bilibili Digest 在 Chrome 侧边栏里整合了字幕、双语翻译、AI 概览、大模型对话、讲解和时间戳笔记，让你在学习思路和语言时不会迷失位置。

- 把字幕变成可读、可搜索的学习资源。
- 把内置字幕或语音识别字幕导出为带时间戳的 SRT 文件。
- 用原文字幕、英文译文或中英对照来学习语言。
- 英文语音识别字幕提供明确的“英文 / 中文 / 双语”显示选项。
- 用 AI 概览、章节、关键引用和选中文本讲解来加深理解。
- 基于完整时间戳字幕和结构总结追问视频细节；每个视频自动保存对话记录，并显示 DeepSeek 上下文缓存的命中用量。
- “概览”展示每个章节的描述性标题与摘要；“结构”在章节有清晰递进关系时用短句标题同时呈现每章内容与递进逻辑，并列或递进较弱的章节则与概览标题保持一致。侧边栏提供按视频记忆的“自动/是/否”选项，控制是否自定义结构标题。
- 用可折叠的结构树（章节 → 关键观点 → 可选细节）快速梳理视频逻辑。
- 点击字幕、概览或笔记里的时间戳，即可跳转到视频对应位置。
- 保存整理好的时间戳笔记，方便日后复习。
- 数据由你自己掌控：使用你自己的 DeepSeek API 密钥、Chrome 本地存储，无分析、无遥测。

Bilibili Digest 是一个本地安装、自带密钥的开源项目。它不在 Chrome 应用商店上架、不包含 API 额度，也不运行开发者服务器。

> 本项目基于 [zarazhangrui/youtube-digest](https://github.com/zarazhangrui/youtube-digest) 修改而来，遵循 MIT 许可。

## 字幕从哪来

Bilibili Digest 会先读取 B 站官方字幕接口中的 UP 主字幕或 AI 字幕。如果视频没有可用字幕，侧边栏会询问是否进行语音识别。确认后，扩展会在本地读取并解码视频音频，把音频切成 30 秒 WAV 分片，再逐片调用 DeepSeek ASR。识别结果会转换成与内置字幕相同的时间戳格式，因此字幕跳转、翻译、概览、结构视图和笔记功能都可以继续使用。

每完成一个分片，扩展就会把进度保存在 Chrome 本地存储中。关闭侧边栏不会丢失已完成分片；失败或取消后重试会从下一个未完成分片继续，不会为已识别的音频重复付费。你可以在设置中关闭这项功能。

### 语音识别费用

DeepSeek ASR 按音频时长计费，不按聊天 token 计费。当前中文官方标价为 **每音频小时 ¥0.78**，限时价为 **每音频小时 ¥0.39**。因此 30 分钟音频约为 **¥0.39（标价）** 或 **¥0.20（限时价）**。扩展会把音频切成 60 个分片，以 3 个并发请求处理，通常约需 **1–5 分钟**；实际时间取决于网络和 DeepSeek 队列。

识别完成后，字幕仍然是普通文本。之后再生成摘要、翻译或讲解时，会按原来的方式消耗 DeepSeek 聊天 token。30 秒分片和并发批次影响请求数量与处理时间，不会改变按音频总时长计算的 ASR 费用。

扩展会在显示费用前读取 DeepSeek 中文官方定价页，并缓存人民币价格 6 小时。价格页不可用或格式变化时会回退到内置人民币价格，不影响语音识别；最终扣费以 DeepSeek 账单为准。处理长视频前，请查看 DeepSeek 官方的[语音转文字指南](https://api-docs.deepseek.com/zh-cn/guides/asr)和[定价页](https://api-docs.deepseek.com/zh-cn/quick_start/pricing)。

### 视频对话与上下文缓存

“对话”栏目要求先完成结构总结。每个问题会使用完整时间戳字幕、结构总结和最近的对话历史。对话按视频及分 P 保存在 Chrome 本地，可单独清除，不会删除字幕、总结、翻译或笔记。

每个新问题仍会调用模型并产生输出费用。DeepSeek 会自动缓存重复的输入前缀，因此连续追问可以复用未变化的字幕和结构总结，并按缓存输入价格计费；第一轮以及重新生成字幕或结构后的请求可能不会命中。命中是尽力而为的优化，不保证发生；每条回答会显示 DeepSeek 返回的缓存命中与未命中输入 token 数。

## 让你的编程 Agent 帮你安装

你不需要懂代码，也不需要使用命令行。把这段消息发给你的编程 Agent：

> 请把这个项目下载或克隆到一个我选择的长期保留文件夹，告诉我准确的完整路径，并让 Chrome 的"加载已解压的扩展程序"使用同一个文件夹。如果第一次安装时需要位置建议，可以推荐 macOS/Linux 上的 `~/Documents/bilibili-digest` 或 Windows 上的 `%USERPROFILE%\Documents\bilibili-digest`，但不要假设我一定使用这些路径。请用通俗的语言带我完成安装和设置。https://github.com/c1025026/bilibili-digest

你的 Agent 应该：

1. 询问你想把项目放在哪里，下载或克隆到那里，并告诉你准确的完整路径。如果需要建议，可以推荐 `~/Documents/bilibili-digest`（macOS/Linux）或 `%USERPROFILE%\Documents\bilibili-digest`（Windows）。
2. 打开下面的 DeepSeek 官方页面，帮你创建自己的账号。
3. 带你在 Chrome 中用"加载已解压的扩展程序"选择你刚才确定的那个准确项目文件夹。
4. 告诉你在扩展的"设置"页面里把 API 密钥填到哪个位置。
5. 打开一个带字幕的 B 站视频，确认字幕和翻译都能正常显示。

安装后请把文件夹放在同一个位置。如果移动或删除源代码文件夹，Chrome 中加载的扩展会失效，需要从新的位置重新加载。

永远不要把 API 密钥粘贴到 AI 聊天、源文件、截图或公开消息里。请直接在 Bilibili Digest 的设置页面自行填写密钥。你的编程 Agent 只需要指出正确的填写位置，不需要看到密钥。

## 手动安装

如果你更愿意自己动手：

1. 打开 [github.com/zarazhangrui/youtube-digest](https://github.com/c1025026/bilibili-digest)。
2. 选择 **Code**，然后 **Download ZIP** 下载压缩包。
3. 选择一个长期保留的文件夹并解压。可选建议：macOS/Linux 用 `~/Documents/bilibili-digest`，Windows 用 `%USERPROFILE%\Documents\bilibili-digest`。你也可以使用其他文件夹。
4. 在 Chrome 中打开 `chrome://extensions`。
5. 打开**开发者模式**。
6. 点击**加载已解压的扩展程序**。
7. 选择你刚才确定的那个准确项目文件夹，其中必须包含 `manifest.json`。
8. 如果想让入口更顺手，可以从 Chrome 的扩展菜单里固定 Bilibili Digest。

因为这是未打包的扩展，它不会自动更新。下载更新或修改本地文件后，请在 `chrome://extensions` 的 Bilibili Digest 卡片上点击**重新加载**，然后刷新已打开的 B 站标签页。移动或删除源代码文件夹都会让未打包的扩展失效，直到你从新位置重新加载。

## 设置你的 API 密钥

Bilibili Digest 只需要一个密钥：

1. **DeepSeek API 密钥**，用于概览、视频对话、讲解、翻译、笔记自动润色和可选的语音识别。

内置字幕直接来自 B 站官方接口；语音识别使用同一个 DeepSeek API 密钥。

### 获取 DeepSeek API 密钥

1. 打开官方 [DeepSeek API Keys 页面](https://platform.deepseek.com/api_keys)。
2. 按提示登录或创建 DeepSeek Platform 账号。
3. 选择 **Create new API key**，给它起一个容易辨认的名字（例如 `Bilibili Digest`），然后创建。
4. 立即复制密钥。完整密钥通常只显示一次。
5. 把它粘贴到 Bilibili Digest 设置里的 **DeepSeek API 密钥**。
6. 如果 DeepSeek 提示余额不足，请到 DeepSeek Platform 账号中充值后再试。

最新账号与接口信息请参阅[官方 DeepSeek API 文档](https://api-docs.deepseek.com/)。价格与 token 用量见 [DeepSeek 定价](https://api-docs.deepseek.com/zh-cn/quick_start/pricing) 与 [token 用量](https://api-docs.deepseek.com/zh-cn/quick_start/token_usage)；DeepSeek 还发布了 [KV cache](https://api-docs.deepseek.com/guides/kv_cache) 优惠说明。粗略估算：一个 30 分钟视频约 2,935 个英文口语词，约 32,600 个输入 token；仅输入费用约 ¥0.03–¥0.07（未计折扣），输出 token 另计。

从侧边栏打开**设置**。你也可以在 `chrome://extensions` 的卡片上，或右键工具栏图标，打开 Bilibili Digest 的**选项**页面。请只把密钥粘贴到设置页的这个字段里。永远不要把密钥粘贴到 AI 聊天、仓库文件、截图或公开消息中。

发布版本只支持 DeepSeek V4 Flash 作为唯一 AI 服务。不支持自定义 OpenAI 兼容服务；不接受上游 Issue 或 Pull Request。

## 常见问题

### B 站视频页面没有显示摘要按钮

- 请确认你在 `www.bilibili.com/video/BV...` 观看页（侧边栏面板也只在这样的页面生效）。
- 在 `chrome://extensions` 的 Bilibili Digest 卡片上点击**重新加载**，然后刷新 B 站标签页。
- 如果页面布局变化，按钮可能需要片刻后自动重新出现。

### 提示"该视频没有官方字幕"

该视频没有 UP 主上传字幕或 AI 字幕。确认后，Bilibili Digest 可以使用 DeepSeek ASR 从音频生成字幕。如果你在设置中关闭了语音识别，请换一个带字幕的视频（播放器上找 CC 图标）。

### 语音识别中断或失败

已完成的音频分片会保存在本地。点击重试即可从下一个未完成分片继续，已经完成的部分会被跳过。请检查 DeepSeek 余额与网络，保持 B 站账号登录；如果 B 站音频流被拒绝，请重新加载扩展并刷新视频页。

### 提示需要登录

部分视频需要登录 B 站账号。请在同一个 Chrome 浏览器中登录 B 站后重试。

### 概览或翻译不出现

打开扩展的"设置"，确认 DeepSeek API 密钥已填写且账号有余额。也可以查看 Chrome 控制台中的错误信息。

## 用你的编程 Agent 进行本地改造

Bilibili Digest 是一个可以自由定制的本地项目。它的设计便于改造：字幕管线、提示词和界面都是本仓库里的普通文件。

想调整 AI 行为，就在编程 Agent 中打开这个项目，编辑 `prompts/` 目录下的提示词文件。官方自定义流程还支持增加更多翻译语言、定制摘要模板，以及词汇笔记本等自然扩展。

如果你要改造它，请先在编程 Agent 中打开 Chrome 通过"加载已解压的扩展程序"使用的那个准确的 Bilibili Digest 项目文件夹，并保留扩展"自带密钥 + 本地存储"的设计。不接受上游 Issue 或 Pull Request；本仓库刻意没有 **Contributing**（参与贡献）章节。

## 隐私

完整的数据流说明请参阅 [PRIVACY.md](PRIVACY.md)，安全说明请参阅 [SECURITY.md](SECURITY.md)。
