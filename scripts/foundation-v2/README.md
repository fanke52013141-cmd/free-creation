# 基础规范 V2.0 验收工具

仅在隔离的当前源码副本中使用，禁止真实用户目录、付费供应商、代替真人批准。此工具不会给失败项升级状态，不会执行安装/推送或自动标记业务通过。Python 3.10+、Git、Node；执行手册原始命令另需 PowerShell 7 和项目锁定依赖。

1. 提取项目负责人提供的 V2.0 原始 Markdown 和 CSV，保留原始字节。不要给检查器任意外部脚本。工具固定识别受审手册 SHA256 0c05c9fa30d4d219c49e4f87aeefacc73ca2aef8b38fbdf2554efcd97e946367。若文件已改版，先审查新版，不能只刷新摘要。
2. 在工作树忽略或仓库外的独立 QA 目录初始化：`python scripts/foundation-v2/foundation_evidence.py init <repo> <manual.md> <qa>/cases.csv`。82 个主编号/418 个明细，初始一律未运行。候选含 HEAD、暂存与未暂存的二进制差异、未跟踪文件清单及内容。不可覆盖已有签收表。
3. `python scripts/foundation-v2/manual_session.py <manual.md> <repo> controls <new-file.ps1>` 生成原始 PowerShell 的隔离结构反例；`baseline` 生成手册规定的四个前置命令和 57 个完整文件基线（需要原定运行环境）。用 `pwsh -NoProfile -File <new-file.ps1>` 执行。仅限用于验证的隔离源码副本。合成闭合清单只用于程序的异常分支，绝不作为产品签收。
4. 依手册实际执行候选全量门禁、原生三入口和人工验证，保存原始证据。看中间状态用 `foundation_evidence.py partial <repo> <manual.md> <qa>/cases.csv`；用 `check` 进行全部 418 行通过的结构检查。`python scripts/foundation-v2/verify_gates.py <repo> <manual.md> <repo>/qa/protocol-<id>` 验正文档 §12.4 收据、必需命令、测试文件和完整业务门禁计划。环境阻塞和未运行仍阻止整体通过。即使结构全绿，仍需审阅每份证据的实际操作、应用进程归属、未跳过的断言、GUI/CLI/MCP 对照以及真实人在场的步骤。
5. 检查器自身的 15 个回归（仅工具层，非产品功能）：设置环境变量 `CANVAS_V2_MANUAL` 和 `CANVAS_V2_ORIGINAL_CSV` 指向上述原件，然后运行 `python -m unittest discover -s scripts/foundation-v2/tests -p 'test_*.py' -v`。不继承实际桌面构建路径变量；不使用用户项目库。
