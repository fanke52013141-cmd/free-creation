Free Creation Lite｜内部测试便携版

Windows x64：从 GitHub Release 直接下载 FC-Win-Image-…zip（图片版）或 FC-Win-Media-…zip（影音版）。右键文件选择「全部解压缩」，打开解压出的 FC-Image 或 FC-Media 完整文件夹，双击里面的 Free Creation Lite Image.exe 或 Free Creation Lite Media.exe。不要从压缩包预览中运行，也不要只移动 exe；可以整体复制解压后的文件夹。无需安装 Node、FFmpeg 或注册码。若使用 Actions 验收附件，请先解开外层 FC-WI/FC-WM（内部才是完整软件 ZIP）；日常使用优先 Release。特意保存到多层超长目录时，建议选 C:\FC 等短路径，不要关闭系统保护。
苹果电脑：适用于 Apple 芯片 Mac（M 系列），不适用于 iPhone、iPad 或 Intel Mac。解压后打开 Free Creation Lite Image 或 Free Creation Lite Media 文件夹，双击里面同名的 .app（Finder 可能隐藏 .app 扩展名），也可将整个 .app 拖入“应用程序”或其他有权限的目录，不要拆开复制内部文件。这个内测版本未经 Apple 公证，Windows 包没有 Authenticode 发布签名；系统可能会提示或阻止运行。不建议关闭系统安全保护。
图片版：项目创建、复制与保存、资源库、画布连线、文本/文件/网址、图片生成/素材/编辑/裁剪/拆分、AI 对话/处理。
影音版：在图片版基础上增加指定的视频生成/素材/截取/抽帧/轨道线和语音合成/音频/声音调整/去气口。随包提供本地媒体工具。
外部模型调用需要你自己的服务连接、账户/密钥及网络，不会随包赠送额度；未包含第三方专有 CLI。不需要软件授权文件。内测包不应转为商业分发，商业用途须另行核实所用 SDK、素材和服务许可。
设置模型：打开「模型设置」，新建或选中供应商，填写自己的服务地址和密钥，添加模型时选择对应类别，然后保存。图片生成模型用于出图；要在 AI 对话中看图，请为文本对话选择支持图片输入的模型。可在已保存模型的高级设置或「模型能力与验证」中分别检查所需能力。验证可能产生供应商费用，按需确认，不必一次验证所有能力。
数据保存在当前用户账户的应用数据目录，两个版本隔离，不写入安装文件夹；复制应用文件夹不会复制项目或密钥。迁移前请单独备份项目和素材。下载后可以在 Windows 用 Get-FileHash -Algorithm SHA256 文件名、Mac 用 shasum -a 256 文件名，对照 GitHub Release 说明中对应版本与平台的 SHA256。下载区只提供四个 ZIP；原始校验文件保留在 Actions 验收产物。
本地媒体工具的来源、许可、完整源码和脚本在影音版 Resources/third-party/media-sources（Windows 为 resources）。第三方清单和通知在 Resources/third-party 或 resources/third-party 中。
