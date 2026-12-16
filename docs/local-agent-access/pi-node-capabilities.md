# Pi 节点能力中心：安装、项目启用、节点授权与实际使用

适用 AI 对话（`chat`）和 AI 处理（`ai-process`）。不改变原有兼容技能库、Agent Flow 授权或外部 MCP 服务端。新增能力仅从本机批准目录获取；项目文件或提示词不是授权凭证。

## 从桌面到模型

1. 打开并保存节点。能力目录归当前设备、当前项目所有；同一项目可以共享包与服务，不共享节点授权。
2. 本地内容技能：单个 Markdown、兼容 JSON 技能包或含 `SKILL.md` 的文本目录。最多 32 个参考文件，限根目录、`references/`、`assets/` 的 md/json/txt/csv；整包上限 128 KiB，正文与单份参考各不超过 32,768 字符。禁止脚本、不认识的依赖、路径穿越和重复文件，不读取清单以外的文件。Markdown 接受 name、description（支持块文本）、version、license、compatibility 和有限的 metadata（version、author、category、license），不是通用 YAML 解释器。固定版本绑定覆盖全部文件内容及元数据的 SHA-256；同版本不能静默覆盖。
3. 普通导入后已安装、未启用。选择可信候选时需本机确认，初始仅入目录，尚未安装或启用。启用候选后，为指定节点开启按需安装并确认；此时固化候选清单。后加入的版本须重新授权后才可发现。
4. Pi 只在获准时收到 `pi_list_skills` 与 `pi_install_skill` 两个工具。前者按需给出该快照的摘要，后者仅接受 id 和 version，服务端复核固定摘要和权限。安装成功返回 `requiresBinding:true`，不会读取正文、自动绑定或增加新工具。要使用仍需单独选择已安装、已启用的版本并确认节点授权。仅当已绑定包具有参考资源时提供 `pi_read_resource`，参数为 id、version、path；一次只取清单中的单个精确文件。
5. MCP 分为注册、测试、启用、勾选工具授权、逐次确认实际调用五步。测试请求人工批准后才连接，成功必须至少发现一项工具；工具描述或输入模式变化、测试失败、禁用或移除会使相关授权失效。调用前重读服务工具清单并比对；工具名改写为固定 `mcp_<摘要前缀>_<名称>`，不可指定宿主命令或借用别的节点的授权。
6. 撤销会结束本节点的能力会话；停用共享版本或服务会撤销所有依赖节点的相关整组授权，其他节点不受影响。运行中断后，调用已发出但结果未确认的项不自动重试，重启后仍阻断；人工核实外部状态后，重新确认授权才可再试。撤销不能保证外部服务回滚已收到的动作。

## 接入和限制

- 远端使用 MCP SDK Streamable HTTP。HTTPS；HTTP 只接受回环地址。禁止地址内账号密码、查询串、片段和重定向；密钥只填桌面独立 Bearer 栏，系统加密不可用即拒绝保存。只对登记地址发送凭据。无需向 CLI 或模型传密钥。
- 本地仅由用户在系统选择框指定单文件 .mjs/.cjs/.js（8 MiB 以内）。每次复核内容摘要并执行已校验的独立副本；固定 Electron Node 可执行文件与受限权限参数，无 shell、npm、自定义参数或环境密钥。此防护不是恶意代码沙箱，脚本依然能联网，只可选择可信来源。不支持任意命令、外部依赖目录、OAuth 登录或后台自动拉取新包。
- 每个节点最多 8 个项目技能、16 个工具；技能指令合计不超过 64 KiB。每台服务最多 64 项工具、8 页，单个声明不超过 16 KiB。只支持受限的普通 JSON 输入模式（不含引用或正则关键字）；工具参数最多 8 KiB，返回只接受文本或结构化 JSON，最多 32 KiB。连接和执行共用 30 秒超时。未获准的模板、跨项目引用、陈旧摘要、错误节点类型均不能取得能力。

## CLI / MCP 同源入口

`pi capability list` / `pi_capability_list` 输入：`{projectId,nodeId,kind}`。只返回所选项目的能力摘要、工具名与固定摘要、本节点授权引用，不返回地址、文件路径、资源、正文、令牌或其他节点授权。

`pi capability configure` / `pi_capability_configure` 输入：`{projectId,request:{projectId,nodeId,kind,action,...},confirmNetwork?}`。外层与内层项目必须相同，目标项目已在桌面打开，按既有写操作提供幂等键。所有外部变更均需桌面用户确认，不能在输入中伪造确认。只有 `test-server` 连接，须显式传 `confirmNetwork:true`。注册本地服务不能传路径或命令；外部注册 HTTP 地址不接受密钥。

示例：先读取目录，从结果选择版本和完整摘要；本机用户确认授权后，通过 `graph.patch` 的 `node.update.config.piCapabilities` 保存与授权完全一致的绑定，再走 `node.execute`。授权不是项目编辑，图编辑也不产生授权。更新图时保留其他配置字段，遵循原图版本和保存机制。

```json
{
  "projectId": "project-example",
  "request": {
    "projectId": "project-example",
    "nodeId": "shape:example",
    "kind": "chat",
    "action": "grant",
    "binding": { "skills": [], "tools": [], "autoInstall": true }
  }
}
```

可用动作：install-skill、install-approved、enable-skill、remove-skill、add-server、add-local-server、test-server、enable-server、remove-server、grant、revoke。各动作严格输入和固定输出契约见生成目录。服务端没有模型可调用的安装 URL、任意命令、授权、启用、写入密钥或免确认外部操作。

## 验收口径

- `test/pi-capabilities.test.ts`：真实 SQLite、本机回环 HTTP 及 Electron 的 Node 模式 stdio，覆盖版本、启停、快照、未知结果防重、密钥回显拦截、跨节点隔离、撤销和取消。
- `test/pi-capability-access.test.ts`：真实 IPC handler、本机项目文件、SQLite 和 LocalAccessService，受控 Electron 窗口与确认框；验证入口一致、拒绝伪造确认、阻止外部密钥、重放回执和撤销。
- `test/pi-agent-skill-install.test.ts`：完整整合后走真实 Pi Agent、应用网关、回环 OpenAI 兼容 SSE，分别验证两类节点由模型自己发现、选择和安装、安装后不能直接使用，人工绑定后方可读取正文。模拟模型返回，不是付费供应商能力或模型自主判断质量评估。
- `test/local-agent-access.test.ts` 中的 “validates Pi capability operations” 会新构建 CLI，在独立进程运行 CLI 和 MCP stdio，核对两个工具及注解，并验证包含明文密钥与伪造授权的输入在到达桌面前被拒绝。本项不依赖本机 Unix socket；本轮环境对该套接字的创建返回 EPERM，因此不能由此推断完整桌面进程间传输通过。


## Agent Flow × Pi：只读版本目录

桌面能力中心和专家 Skill 选择器复用 `skill-library:catalog`。CLI 为 `skill catalog`（`skill.catalog@1`），MCP full 为 `skill_catalog`，core 可经渐进工具发现并调用。输入是活跃且已保存的 `projectId`，可选 `offset`（默认 0）、`limit`（默认 256，最多 1000）。无已打开的可信桌面画布时拒绝；读取不需要打开某个 AI 节点，且不修改图或项目索引。

只返回来源、名称、精确 `{source,id,version,contentHash}`、安装/启用状态和资源数量。Flow 是本机旧库，Pi 是当前项目库存，两者即使同名同版本也分开，不自动替换。 `ready` 只表示库存已安装且已启用，不表示节点获得运行授权。 `total` 仅统计已验证来源的条目；若某个来源损坏或不可读，`errors` 报来源及确认过的错误码，不静默改用另一来源。目录不返回正文、参考路径、连接地址、服务器声明、凭据或授权。

新目录和精确版本元数据查询不安装、启用或执行技能，不替旧 Flow 项目重写 pin/hash，不移植 Pi 授权，不接入 MCP 执行。旧 `skill.list` / `skill.install`、`pi.capability.list` / `configure` 及专业 JSON 现有边界保持。安装、项目启用、节点授权仍由各自原有机制处理。真正的内容装载、外部副作用和重新执行不属于本批。
