# 商业离线版构建通道（L0）

L0 只定义客户构建与内部检查，不生成 NSIS、签名或对客户发包。已有开发、自用和免授权发行入口行为不变，不可用它们代替商业授权交付。

| 项目                      | 商业离线通道                                                                       |
| ------------------------- | ---------------------------------------------------------------------------------- |
| 构建 profile              | `commercial-offline`，只允许构建命令与同名 Vite mode 配对                          |
| Windows 应用标识 / 展示名 | `com.canvas-studio.commercial-offline` / `Canvas Studio Offline`                   |
| 编译暂存                  | `dist/commercial-offline-compile/out`，与现有构建的 `out/` 分离                    |
| 规划中的安装包输出        | `dist/commercial-offline`；当前 `beforePack` 无条件阻断                            |
| 产品协议                  | 沿用 `com.canvas-studio.app`；不同通道用不同受信根和本地数据身份隔离               |
| 客户账号数据              | Windows 应用数据目录的 `canvas-studio-commercial-offline/data`；不自动搬迁现有数据 |

## 构建需要两个来源

1. 发证侧提供经确认的生产根**公钥** JSON。构建侧只接收普通文件路径 `CANVAS_COMMERCIAL_TRUSTED_ROOT_FILE`，不接收私钥、签发人证书或签发密码。其四个字段必须为 `version: 1`、`environment: "production"`、`kid`（规范 Ed25519 SPKI 的完整 SHA-256）和 `publicKey`（该 SPKI 的无填充 base64url）。不允许附加字段或重复键。普通 `init-root` 写的是开发联调文件，不能用于客户构建。
2. 独立发布审核须比对卖家的真实根指纹，再将它登记至 `build/commercial-offline-release.ts` 的 `approvedRootKid`。预设为 `null` 表示未登记，不会接受任意自称生产的公钥。没有覆盖此 pin 的环境变量。测试通过纯解析器传参使用固定公钥，不应修改正式 pin。

在上述前提具备后，`npm run build:commercial-offline -- --preflight` 只校验配置、不会编译。去掉 `--preflight` 才执行业务类型检查及商业 JS 暂存构建，并检查入口、QA 包含项、source map、是否排除开发公钥以及生产根是否只嵌入主进程。已知开发根的指纹可留下，用于明确拒绝它，不可把开发公钥打包。此命令只用项目锁定的本地工具，不调用打包或签名。商业 mode 下不允许叠加 owner、distribution、开发/QA 或非生产 Node 环境。请在独立受控构建环境运行。

### 不可将 L0 暂存目录交给客户

`electron-builder.commercial-offline.yml` 目前只有独立渠道身份及封包卡点，不能产出商业安装器。后续还需按安全计划完成原生依赖与 ASAR、完整性和 Authenticode、Windows 安装及离线双机验收，再由单独发布审核解除卡点。错误码不包含公钥来源路径或文件内容。
