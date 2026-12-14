# Free Creation · 线上 CI 回归整改方案

基线：`9768bcec7dd93271b3f918e22c56b085a565ef3b`，实际线上 [CI #516](https://github.com/fanke52013141-cmd/free-creation/actions/runs/49236444889) 38/51 检查通过，13/51 失败。Windows runner 项目单测 4603 通过、2 失败、7 跳过；除单测门禁外另有12项视频桌面专项红灯。不是正式发布、安装包或真实付费调用。

## 整改批次及验收

| 组 | 线上失败 | 根因及优化方向 | 验收要求 |
| --- | --- | --- | --- |
| A 权限核验与传输 | `local-agent-access.test.ts` 中 Windows ACL 核验进程返回1 | 既有生产 ACL 设置成功启动，测试只见脱敏的子进程错误，无法断言权限配置异常；以 Windows SID/owner/DACL 直接只读检查替代不透明的 Get-Acl 脚本。拆 ACL 和传输拒绝测试，保持 fail closed。 | 保留原单ACE、当前SID、完整控制、Allow、禁止继承的全部校验；错误及过期实例不分派；诊断不泄漏路径/SID/令牌。不用空输出冒充通过。 |
| B 固定引用内容 | `video-task-recovery.test.ts` 等长视频内容改写未拒绝 | 文件路径、inode、大小、mtime 的缓存不能证明内容一致。冻结/重验均逐块计算实际字节摘要，核对前后文件句柄和路径状态，保留原校验语义。 | 强制同大小同mtime、原核对摘要已缓存的图/音/视频及混搭引用，漂移不重挂、不写新任务、不发生POST；正确引用仍恢复；大成片内存使用有界。 |
| C 固定视频交互 | video、first-frame、first-last-frame、reference、motion-reference、media-transfer、audio-reference、multi-reference；`AGENT_REOPEN_VIDEO_FIXED_CLICK_FAILED/DRAG_FAILED` | 实际 Chromium 指针验证正常；原隐藏 Electron window 使用依赖 focus 的 `sendInputEvent`，测试输入路径不可靠。采用可等待实际回执的 CDP 原生鼠标/键盘派发，仍校验命中、选中、移动距离、双击预览、Esc及持久化；发现真实缺陷则修业务。 | 原八个专项继续全部执行，不删断言。保持固定资产版本、提交次数、A/V参考及重开状态检查。 |
| D 视频评审/并行日志 | video-rework、parallel-media、parallel-review、parallel-queue；`VIDEO_REVIEW_TERMINAL_UNPAIRED_WORKFLOW` | 真实 executor 已发 `workflow.waiting`，日志事件注册和配对/导出摘要漏掉暂停。等待正确关闭本次执行段而不是伪造成功；续跑关联新段。 | start与一个保存的wait/completed/failed/cancelled配对，检测孤儿/重复/缺失；不把等待当成功，不丢工作流/任务/媒体诊断或付款前置。 |

对全部变更做日志影响检查、Agent CLI/MCP 契约守卫、类型/规范/日志、专项回归和生产构建。只允许真正环境阻塞单列，不跳过已有验证或放宽权限。如果本地不能复现 Windows 原生运行，先上传独立候选并运行原GitHub门禁，只有证据支持才判断通过。更新 main 必须与验证的候选树一致，非强推；若远端 main 变化，重新合并和复验。

## 二次复验发现及补救

恢复 `workflow.waiting` 后，原桌面返工及并行测试进一步暴露异步视频结果诊断归属漂移（控制查询的 trace 错配到原提交的下载和入库）。为任务输入记录最小原请求关联字段 `submissionTrace`，控制事件保留调用方，原任务恢复与媒体结果沿真实提交 trace/span/request；历史任务缺失显式 `correlationMissing`。不新增供应商提交、改写业务 API 或虚构旧关联。回归同时检验新旧持久记录、畸形 ID、双进程式重开、请求计数与事件配对。

定向修复证据：同等文件元数据下 6 类基线漏检复现并修复（16 文件 454/454，另 5/5 定点竞态）；ACL 9/9 合成权限、4/4 进程内实际服务/SQLite 传输替身，Linux 原生 AF_UNIX 受沙箱限制；观察性与视频恢复定向 140/140，原返工 13/12 段→13/13、并行媒体 11/11、多参考 6/6、普通视频 6/6，均为隔离浏览器/主进程业务替身，无付费调用。最终 Windows CI 以候选 PR 实际结论为准。
