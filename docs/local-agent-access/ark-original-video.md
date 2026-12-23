# 编辑或延长已有方舟视频

选择「多参考」，在视频生成节点的参考视频端口连接一段本项目、同一中国方舟连接 24 小时内成功生成并已入库的原片。可选连接图片或音频。选「编辑原片」或「延长原片」；「作为参考生成新视频」保持原有行为。

| 操作 | Agent 设置 | 输入和结果 |
| --- | --- | --- |
| 编辑 | `mode: "reference", params: {sourceOperation: "edit"}` | 原片 4–30 秒；按原画幅、原时长生成另一份视频。 |
| 延长 | `mode: "reference", params: {sourceOperation: "extend", duration: 6}` | 原片 2–30 秒；画幅沿用原片，指定生成时长 4–30 秒。在提示词中写明需要前延还是后延。 |

两种操作均另存结果，不覆盖输入，也不会自动替换时间线。素材不可读取、认证变更、过期、非本项目自产或已被改写时不提交，不会偷偷将本地视频发到公开服务。任意导入视频、指定区间/像素蒙版精准重绘不在此功能范围。实际模型生成需账号开通，离线验证不等于真实付费出片。

仅对官方中国方舟端点及已核实 ID 启用：`doubao-seedance-2-6-261215`、`doubao-seedance-2-5-260628`、`doubao-seedance-2-5-flash-261115`。不将这组参数推到即梦 CLI、Vidu CLI、千问网页和 Ark 兼容代理。

[方舟任务模式](https://console.volcengine.com/ark/region%3Acn-beijing/docs/seedance-2-5-and-2-6) · [接口输入格式](https://console.volcengine.com/ark/region%3Acn-beijing/docs/create-video-generation-task-api)
