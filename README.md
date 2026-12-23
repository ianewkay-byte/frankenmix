# 缝合怪 FrankenMix

DJ 串烧 App：自动测 BPM/拍点/调性/段落，多轨时间线拖动，多种过渡（低频交换 / 滤波交叉 / 回声飞歌 / 硬切），半叠 + 总线预设，一键对拍编排，AI 编排（OpenAI 兼容），导出 MP3/WAV。

- Web 本体在 `web/`（由 CI 下载打包）
- iOS 壳：`ios/` + `project.yml`（XcodeGen），Workflow `Build iOS IPA`
- Android 壳：`android/`（WebView），Workflow `Build Android APK`
