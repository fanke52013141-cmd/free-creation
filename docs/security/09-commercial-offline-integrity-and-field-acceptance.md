# 商业离线版：安装完整性、签名修复及现场验收（L4 / L5）

**判定：开发侧校验链可测；不能发售。** 本轮没有生产签名、Windows 安装器、经审查的硬件证明器或实机验收结果。商业 `beforePack` 仍无条件拒绝，商业发证 CLI 仍执行硬件证明要求。资料核对工具即使成功也固定输出 `releaseAuthorized: false`，不负责放行打包、发证、安装或分发。

## 客户会看到什么

付费版先取得独立用户目录的单实例锁。主进程在日志、授权服务、业务数据库、业务 IPC、模型和本机代理接入启动前要求安装完整性检查返回明确的 `true`。文件缺失、签名错误、读取失败、未知结果均停止启动，使用固定提示 `LICENSE_COMMERCIAL_INTEGRITY_FAILED`。此时：

1. 保留现有工程、媒体、授权文件和密钥。不要清空数据目录、删除安装或在受损副本里启动修复工具。
2. 联系授权方，在另一台可信设备上使用独立取得的受审工具和公钥，核对正式安装器的发布者签名、版本、安装器字节及分离回执。核验失败不要运行该安装器。
3. 由客户或受信支持人员先备份数据，再通过正式签名覆盖修复或重装，复查授权、项目打开及媒体引用。这里**没有**自动执行安装器、替换、删除、自毁或回写用户目录的功能。

确认安装文件无误不是许可。身份不合格仍只能进入原有授权流程。旧开发、自用及原发行版不增加此项启动校验。

## 独立的两次签名

`build/commercial-offline-release.ts` 中 `approvedRootKid`、`approvedArtifactKey` 和 `approvedElectronVersion` 当前均为 `null`。前者是发证根指纹，第二个为**独立**发行公钥（`{kid, publicKey}`，Ed25519，SPKI DER 无填充 base64url，指纹 `sha256-` 加 64 位小写十六进制），第三个为经过支持期、ABI 及功能审核的确切 Electron 版本。无运行时换钥、跳过或降级参数；与开发根或许可根相同的发行钥不被接受。由受控审查核对岗位分离，禁止使用签发人、实测夹具或私钥代替发行公钥。

以下是**未来具备真实授权材料后**的核验顺序。所有参数均为本地绝对路径，`ROOT` 是干净、不可写的单一安装根，`EXE` 是另存的最终安装器，`RECEIPT` 是安装包之外的分离回执。命令按 `npm run --silent security:commercial-integrity -- <动作> <参数...>` 调用；任何非零退出码都要停止。

| 顺序 | 动作与参数 | 必须做到 |
| --- | --- | --- |
| 1 | 独立构建核查 | 固定提交和依赖，检查 L0 暂存来源/QA/公钥，核实工具与原生依赖来源。先完成运行时配置以及所有内层可执行文件的发布者签名和核验。 |
| 2 | `prepare-inventory ROOT` | 对确定的目录布局扫描、排序、哈希，输出独立发行岗位审核的签名请求；不读取私钥、不自动签名。 |
| 3 | `verify-inventory ROOT` | 受控外部签名方将规范信封放在 `ROOT/canvas-studio.inventory.json`。工具重新验证签名及全部文件字节；生成清单后不能改动内部文件。 |
| 4 | 封装并完成最终安装器 Authenticode 签名 | 人工核对发布者证书指纹、信任链、时间戳、目标平台与架构。必须在受控 Windows 工位核验，不允许以项目内 Ed25519 回执代替 Windows 验签。 |
| 5 | `prepare-receipt ROOT EXE` | 先重验内部清单，再将**已签完**的最终安装器名称、长度、SHA-256 与内部清单信封 SHA-256 一并提交外部签名。回执不能写回安装器或安装根。 |
| 6 | `verify-repair EXE RECEIPT` | 不依赖当前受损安装，独立验证待修复介质及回执。只读；不执行程序。 |
| 7 | `verify-delivery ROOT EXE RECEIPT` | 用真实干净安装目录复核内外签名及清单关联。同版本但不同内容的两份合法签名也不能混交。 |
| 8 | `audit-devices ROOT EXE RECEIPT` | 先验证上述关联，再从标准输入接收现场记录并核对一致性。不能替代原始证据审查或硬件证明。 |

签名请求 `job` 含用途、`kid`、负载与 `signingInputBase64url`。外部审核方必须独立核查文件并从负载重建待签名原始字节：`UTF8(用途域) || 00 || UTF8(kid) || 00 || 规范JSON(payload)`。内层用途域 `CS/commercial-resource-inventory/v1`，外层用途域 `CS/commercial-installer-receipt/v1`。签名返回文件为 `{kid, payload, sig}` 的规范 UTF-8 JSON，`sig` 为无填充 base64url；无 BOM、额外键、尾换行、重复键。不能仅看待签字节字段，不能把 CLI 打印的整行当作信封。安装器文件名必须精确匹配 `canvas-studio-commercial-offline-版本-setup.exe`。

### 当前布局与边界

- v1 面向物理目录 `resources/app`，要求独立 `canvasBuildProfile`、`canvasAppId`、产品版本、六个原有入口、CLI 启动器、三个工具和桌面主程序。签名清单只排除根目录下该清单自身。其余每个文件以相对路径（正斜杠、NFC）、大小和 SHA-256 组成 `{path,size,sha256}`，按路径 UTF-16 顺序排序，对规范 JSON 数组计算 SHA-256。清单签名还绑定总字节数、文件数、版本、平台、渠道和两类公钥身份。
- 文件分块读取，单文件至多 4 GiB、合计 16 GiB、至多 10 万个文件与目录、深度不超过 64；签名信封最多 8 KiB。拒绝符号链接、可检测的硬链接、重复大小写文件名、非普通文件、QA 入口、应用输出映射文件和未审查的 ASAR 布局。更换路径、追加文件、替换同长度字节都会使旧清单不匹配。
- **封装尚未完成。** 安装器生成的额外卸载器、自动更新的工具、共享目录与可变文件不能直接落入该不可变根；须先设计实际布局，并验证装前与装后清单一致，不应简单排除可执行文件。若迁移 ASAR，要独立设计正式归档校验、原生依赖与受限代理运行机制，不能直接沿用目录 v1。
- 这是启动前业务准入，不是 OS 信任根。Electron、入口及静态依赖已经执行过加载，检查后文件被替换、管理员改写整个校验程序、映射盘/重解析点、回滚整套旧签名环境等不能靠此实现排除。操作员应使用受控本地磁盘、只读安装权限、可信工具及独立的 Windows 发布者验证。未声称抗全部逆向、实时撤销或所有权人不可绕过。

## L5 现场记录：三台实体机，同一候选

先取得两台不同 TPM 的物理 Windows x64 设备 A、B 和一台无 TPM 设备 C，使用同一已签名安装器、独立数据目录和断网环境。记录原始核验输出、授权网络监控、文件前后对照以及完整流程时间；禁止用虚拟提供者、软件密钥或“设备自称有 TPM”替代。授权网络为零不代表云模型可离线运行。

1. 三台干净安装并核实发布者、应用清单及最终回执。未激活时验证受保护工作无法开始。用**独立测试副本**验证损坏时停止启动、数据不变，勿改客户安装。
2. A/B 分别导出申请，卖家在隔离工位核实真实硬件证明、审批、离线签名。导入同机合法授权，重启后重复打开项目。每台至少一次完整合格流程且必须全部成功。重复导出必须逐字节一致。二者交换授权必须均拒绝，错误签名、旧授权、撤销更新、多开以及签名修复保留项目都要取证。C 必须无法激活。
3. 每台 TPM 设备分别记录冷启动到可操作、首次打开项目到可操作耗时至少三次，单位毫秒。工具按合并样本最近秩统计 P95；另与同机基线比较，不将计数通过误称为性能合格。
4. 由独立验收人审查原始记录。向 `audit-devices` 的标准输入传入一个不超过 64 KiB 的 UTF-8 JSON 对象，`format` 为 `commercial-field-records-v1`，`devices` 恰含三条。不得加入密钥、工程、原始设备序列号或客户信息。

字段的机器可读定义见 `scripts/commercial-field-evidence.ts`。每条包含不同的脱敏 UUID `deviceRef` 和原始证据摘要 `evidenceSha256`，同一对 `installerSha256`、`manifestSha256`；`source` 为 `physical-win32-x64-offline`，已验证发布者、干净安装、无授权拒绝和损坏拒绝。授权联网尝试、未授权工作、客户文件损失必须均为 0。两条 `hardware: tpm` 记录各自授权原件及重导摘要、另一机被拒授权摘要、硬件证明复核、合法次数、拒绝与恢复结果以及时间样本；`hardware: no-tpm` 记录拒绝激活且成功次数为 0。

**记录核对不是硬件认证。** 摘要和人工确认字段只能辅助交叉复查，工具不读取原始设备日志，也无法证明是实体机。缺失、失败、重复、版本不符或混用候选返回非零退出码。成功仅表示记录自洽，始终标注 `attestationEstablishedByThisCheck: false`、`releaseAuthorized: false`。

## 仍未通过的发行前提

- 实际受审的 Windows TPM 硬件证明器及真实根、独立发行公钥、签发岗位与隔离密钥设施。
- 商业运行时升级与支持期审核：锁文件中的 Electron 39.8.10 已超出官方支持期。须在候选上重建并验证原生模块、业务窗沙箱、最小预加载接口、IPC 来源与导航策略，以及独立受限的 CLI / Pi 工作者。当前仍有 Electron Node 启动依赖，不能盲目改变 fuse 并称兼容。
- 受控签名的程序、安装器、SBOM、发布者验证、实际安装布局、修复与双机/无 TPM 实测，均无正式证据。不得以应用内自检或合成记录代替。

参考：[Electron 支持计划](https://releases.electronjs.org/schedule)、[安全清单](https://www.electronjs.org/docs/latest/tutorial/security)、[ASAR 完整性](https://www.electronjs.org/docs/latest/tutorial/asar-integrity)、[Electron Fuses](https://www.electronjs.org/docs/latest/tutorial/fuses)、[Microsoft SignTool](https://learn.microsoft.com/en-us/windows/win32/seccrypto/signtool)。

## 本地开发验证，2026-12-17

代码 `2c280fc9a31d38843a55aa45f87d0f72220ed3d1`，基线 `6d017b5`。Linux 上使用项目 Electron 的 Node 测试运行器，**20 套 244 项通过，54.32 秒**。其中清单和回执 26 项、现场记录一致性 19 项、真实主进程启动逻辑配合 OS / 窗口替身 22 项。主进程的拒绝、未知结果和读取异常均未打开授权服务、业务窗口、数据库、模型或本机代理；现有项目标记保持不变。主进程正向用例用校验替身验证次序；签名和文件校验在独立用例中使用真实加密算法、临时内存测试密钥和合成字节。未对 Windows 实际安装目录运行。

真实 CLI 入口的六个动作在未登记信任材料时均返回 `COMMERCIAL_RELEASE_TRUST_UNAVAILABLE`，未写入文件。两次先失败再修复：在 Electron 对 ASAR 路径做普通文件操作前先拒绝；显式拒绝可能被模式校验器忽略的特殊 JSON 键。四项 `tsc --noEmit`（协议、旧发证、商业发证、桌面 Node）及变更文件 ESLint / diff 检查通过。复验命令示例（Linux）：

```sh
node scripts/run-vitest.cjs run --maxWorkers=1 --minWorkers=1 test/commercial*.test.ts test/license-service.test.ts test/license-protocol.test.ts test/license-issuer.test.ts test/license-keypackage.test.ts
```

以上只是该独立分支，未将后续客户端策略导入、卖家台账及其他功能分支的集成测试计入。
