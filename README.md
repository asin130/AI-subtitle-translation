# Netflix AI 字幕实时翻译 (Mac Chrome 离线插件)

自动识别 Netflix 视频中的任意外语/繁体字幕，调用 AI 模型实时翻译为地道**简体中文**，支持**双语字幕叠加**与**仅显示简体中文**自由切换。

---

## 一、 Mac 电脑 Chrome 浏览器离线安装步骤

1. 打开 Mac 上的 **Google Chrome** 浏览器。
2. 在地址栏输入以下地址并回车：
   ```text
   chrome://extensions/
   ```
3. 打开页面右上角的 **「开发者模式」(Developer mode)** 开关。
4. 点击页面左上角出现的 **「加载已解压的扩展程序」(Load unpacked)** 按钮。
5. 在弹出的访达 (Finder) 窗口中，选择本文件夹：
   ```text
   /Users/sai/Downloads/opencode项目/Netflix
   ```
6. 点击「选择」，插件即安装完成！建议点击浏览器右上角拼图图标 🧩，将 **Netflix AI 字幕实时翻译** 固定 (Pin) 到工具栏。

---

## 二、 配置与使用方法

1. 点击 Chrome 右上角的 **N** 插件图标打开设置面板。
2. **选择 AI 服务商预设**：
   - **DeepSeek（推荐）**：翻译地道、响应快、价格极低（Base URL: `https://api.deepseek.com/v1`，模型: `deepseek-chat`）
   - **OpenAI 官方**：Base URL: `https://api.openai.com/v1`，模型: `gpt-4o-mini`
   - **阿里云通义千问**：Base URL: `https://dashscope.aliyuncs.com/compatible-mode/v1`，模型: `qwen-plus`
   - **SiliconFlow 硅基流动 / Groq / 本地 Ollama / 任意第三方中转站**：均可直接选择或自定义填写。
3. 填入你的 **API Key**，点击 **「测试连接」** 确认返回测试译文后，点击 **「保存配置」**。
4. 打开 [Netflix](https://www.netflix.com) 播放任意视频，**在 Netflix 播放器右下角开启任意一种原文字幕（如英语、日语、韩语等）**，插件会自动识别并实时渲染简体中文字幕。
5. 观看过程中可随时打开插件弹窗，实时切换 **「双语字幕叠加」** 或 **「仅显示简体中文」**，以及拖动滑块调节字号大小与颜色。
