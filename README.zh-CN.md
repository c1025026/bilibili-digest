# Bilibili Digest

[English](README.md) | [简体中文](README.zh-CN.md)

把每个 B 站视频变成一份可以深入学习的资料。Bilibili Digest 在 Chrome 侧边栏里整合了字幕、双语翻译、AI 概览、讲解和时间戳笔记，让你在学习思路和语言时不会迷失位置。

- 把字幕变成可读、可搜索的学习资源。
- 用原文字幕、英文译文或中英对照来学习语言。
- 用 AI 概览、章节、关键引用和选中文本讲解来加深理解。
- “概览”展示每个章节的描述性标题与摘要；“结构”在章节有清晰递进关系时用短句标题同时呈现每章内容与递进逻辑，并列或递进较弱的章节则与概览标题保持一致。侧边栏提供按视频记忆的“自动/是/否”选项，控制是否自定义结构标题。
- 用可折叠的结构树（章节 → 关键观点 → 可选细节）快速梳理视频逻辑。
- 点击字幕、概览或笔记里的时间戳，即可跳转到视频对应位置。
- 保存整理好的时间戳笔记，方便日后复习。
- 数据由你自己掌控：使用你自己的 DeepSeek API 密钥、Chrome 本地存储，无分析、无遥测。

Bilibili Digest 是一个本地安装、自带密钥的开源项目。它不在 Chrome 应用商店上架、不包含 API 额度，也不运行开发者服务器。

> 本项目基于 [zarazhangrui/youtube-digest](https://github.com/zarazhangrui/youtube-digest) 修改而来，遵循 MIT 许可。

## 字幕从哪来

Bilibili Digest 通过 B 站官方字幕接口读取字幕。只有带有 UP 主上传字幕或 AI 字幕的视频才能生成摘要；没有任何字幕轨道的视频会明确提示"该视频没有官方字幕"。扩展不会对音频做语音转写，因此也不需要付费的语音转文字服务。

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

1. **DeepSeek API 密钥**，用于概览、讲解、翻译和笔记自动润色。

字幕直接来自 B 站官方接口，因此不需要任何字幕服务密钥。

### 获取 DeepSeek API 密钥

1. 打开官方 [DeepSeek API Keys 页面](https://platform.deepseek.com/api_keys)。
2. 按提示登录或创建 DeepSeek Platform 账号。
3. 选择 **Create new API key**，给它起一个容易辨认的名字（例如 `Bilibili Digest`），然后创建。
4. 立即复制密钥。完整密钥通常只显示一次。
5. 把它粘贴到 Bilibili Digest 设置里的 **DeepSeek API 密钥**。
6. 如果 DeepSeek 提示余额不足，请到 DeepSeek Platform 账号中充值后再试。

最新账号与接口信息请参阅[官方 DeepSeek API 文档](https://api-docs.deepseek.com/)。价格与 token 用量见 [DeepSeek 定价](https://api-docs.deepseek.com/quick_start/pricing) 与 [token 用量](https://api-docs.deepseek.com/quick_start/token_usage)；DeepSeek 还发布了 [KV cache](https://api-docs.deepseek.com/guides/kv_cache) 优惠说明。粗略估算：一个 30 分钟视频约 2,935 个英文口语词，约 32,600 个输入 token；按公开价格计算，每次摘要约 $0.002 至 $0.006 USD（未计折扣）。

从侧边栏打开**设置**。你也可以在 `chrome://extensions` 的卡片上，或右键工具栏图标，打开 Bilibili Digest 的**选项**页面。请只把密钥粘贴到设置页的这个字段里。永远不要把密钥粘贴到 AI 聊天、仓库文件、截图或公开消息中。

发布版本只支持 DeepSeek V4 Flash 作为唯一 AI 服务。不支持自定义 OpenAI 兼容服务；不接受上游 Issue 或 Pull Request。

## 常见问题

### B 站视频页面没有显示摘要按钮

- 请确认你在 `www.bilibili.com/video/BV...` 观看页（侧边栏面板也只在这样的页面生效）。
- 在 `chrome://extensions` 的 Bilibili Digest 卡片上点击**重新加载**，然后刷新 B 站标签页。
- 如果页面布局变化，按钮可能需要片刻后自动重新出现。

### 提示"该视频没有官方字幕"

该视频没有 UP 主上传字幕或 AI 字幕。Bilibili Digest 无法从音频生成文字稿。请换一个带字幕的视频（播放器上找 CC 图标）。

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
