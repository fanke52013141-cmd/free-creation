# 结构化创作数据与外层循环用法

> 本页是示例，不定义第二套协议。以 [节点契约 §4](../NODE_CONTRACT_SPEC.md#4-端口契约)、[节点流规范](./NODE_FLOW_SPEC.md) 和 `src/shared/node-schemas.ts` 为准；以下模板用于解释数据来源，不是侧面执行入口。

创作数据不需要多个“角色节点”“场景节点”堆出各自的 UI。所有创作对象都通过同一个**结构数据**节点编辑、校验和传递；差异只由版本化 Schema 决定。

## 数据协议

| Schema                | 必填字段                    | 可选字段                                                              | 用途                   |
| --------------------- | --------------------------- | --------------------------------------------------------------------- | ---------------------- |
| `character.profile@1` | `id`、`name`、`description` | `appearance`、`persona`、`voice`、`tags`、`referenceImageIds`         | 人物设定与提示词上下文 |
| `scene.definition@1`  | `id`、`name`、`description` | `location`、`timeOfDay`、`mood`、`tags`、`referenceImageIds`          | 场景设定               |
| `shot.definition@1`   | `id`、`scene`               | `dialogue`、`sound`、`camera`、`duration`                             | 单条镜头，可组装为分镜 |
| `prompt.bundle@1`     | `prompt`                    | `negativePrompt`、`style`、`aspectRatio`、`seed`、`referenceImageIds` | 可追溯的生成提示词包   |

媒体只以 `referenceImageIds` 这类资产 ID 引用，绝不把图片二进制塞入 JSON 或连线。

## 结构数据节点

节点有两种输入：`in-context`（多条 JSON）和 `in-text`（多条文本），输出为所选 Schema 的 `out-json`。选择 Schema 后，右侧 I/O 面板会显示实际的 Schema ID 与版本。

正文是用户可编辑的 JSON。它可以显式引用输入：

```json
{
  "id": "scene-1",
  "name": "霓虹雨巷",
  "description": "{{input[0].name}} 穿行在雨夜街头"
}
```

`{{input[0].name}}` 只读取第一条接入 `in-context` 的数据；`{{text}}` 只读取 `in-text`。没有“自动找角色节点”“按标题猜输入”的隐藏规则。运行会把变量解析为实际值，并执行字段级校验；例如缺少 `description` 或 `seed` 不是数字都会失败且不输出。

## 内置模板

- **角色→场景→分镜**：角色、场景和镜头均使用结构数据节点，镜头再组装为 `storyboard.shots@1` 交给分镜板。
- **分镜→导演台**：通过 `storyboard.shots@1` 的明确端口把分镜板连接到导演台。
- **提示词包→生图**：通过 `prompt.bundle@1` 的 `in-prompt` 端口交给图片节点；视频节点也提供同名端口。当前图片/视频驱动读取 `prompt` 和 `style` 形成正向提示词，其余字段仍保留在结构数据中供后续能力驱动使用。

## 批量创作：普通画布循环

`iterate.out-item` 是当前项的临时作用域，接向真实且可兼容的循环体入口；`out-items` 是全部处理后的普通结果列表，不回进循环体。执行器不假设入口必须是 `in-json`。例如：将 `out-item` 连到结构数据节点的 `in-context`，生成 `prompt.bundle@1` 再接生图 `in-prompt`。也可以用类型匹配的、已发布固定版本节点流作循环体；不能把整个循环节点封装进节点流。

桌面运行器为每项隔离运行状态、资源与结果，并发 1–4（缺省 2），无并行能力的宿主降为 1。汇总始终按输入顺序，不按供应商完成的先后。单项 ID、内容、循环体版本及外部上下文决定能否复用；只重跑失败项也不能覆盖未匹配的旧成功项。费用未知、已提交但没有可核对回执时先核查，不能将停止/重开解释为任意自动再发。详细的暂停、失败、检查点和恢复规则只在节点契约 §4.4 的迭代作用域维护。

**分镜→批量生图**：分镜结构 → 镜头列表 → 逐项循环 → 镜头提示词 → 生图。列表转换产出 `list.items@1`；循环的 `out-item` 连到提示词上下文，生图节点消费真实的提示词包。先确认所选模型可用、费用与范围，再运行。供应商拒绝或结果未知按执行日志核对，不由模板伪造结果。

## 兼容策略

Schema ID 与 version 都是端口契约的一部分。未来新增字段且保持可选，可在同一版本内兼容；修改必填性、字段含义或数据形状时必须升级版本并提供迁移或拒绝策略。通用 `json.any@1` 可以作为显式适配输入，但运行时仍以目标 Schema 做字段级验证。
