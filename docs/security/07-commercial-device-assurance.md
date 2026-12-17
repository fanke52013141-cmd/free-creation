# 商业离线设备证明与发布门槛（L2b）

标准流程仍计划离线，在具备独立可信硬件证据的客户机上，客户发 `.csreq`、卖家回 `.cslicense`。L2a 的签名持有仅供开发验收；正式商业要求真实 TPM，**尚无已审查的验证器和实体机证据，不能开始或完成新发证**。生产根未开通、未签名打包。

- 发布策略 `issuerTrustProfile` 固定 `tpm-attested-v1`。也识别需卖家新挑战的 `tpm-attested-fresh-v1`；两档目前都会返回 `COMMERCIAL_TPM_ATTESTATION_UNAVAILABLE`。策略标签是要求，不是验证结果。
- 正式 CLI 的 `prepare`、`finalize` 在读公钥、申请、回执或开启台账前拒绝。台账方法单独使用也拒，不消耗席位、递增签发序号、提交结果或写待签文件。审批及已经提交的历史授权仍可按原字节取回。
- 不支持通过环境变量、启动参数、客户端字段或空值改用较低档。内部要求低于发布底线报 `COMMERCIAL_ISSUER_TRUST_PROFILE_DOWNGRADE_DENIED`；不认识的标签报 `COMMERCIAL_ISSUER_TRUST_PROFILE_INVALID`。没有可注入的硬件验签回调或“硬件已验证”标志。开发测试的成功结果不代表正式模式可以发证。

| 证据                          | 能说明                                            | 不足以说明                                     |
| ----------------------------- | ------------------------------------------------- | ---------------------------------------------- |
| v1 的 `tpm-pcp` / EK 摘要     | 设备申请端的申报值                                | 真实 TPM、私钥持有或新鲜性                     |
| L2a v2 的设备签名             | 请求签署时持有 `K_sign`，两公钥及签名正文未被修改 | K_wrap 私钥持有、硬件来源、设备此刻在场        |
| 官方客户端本机随机挑战        | 当前 Windows 账户下对应的两把密钥可用             | 卖家有独立硬件证明                             |
| 受信任的 EK/AK 与应用密钥证明 | 链、对象、应用公钥及属性全部相符时，可归因于 TPM  | 没有卖家先给予的随机挑战时，不能说明本次刚响应 |

## 正式接入尚需满足的条件

1. **离线信任。** 卖家维护经审核、受管版本的厂商 EK 根/中间证书或预登记的企业 AK 信任库，不把申请文件自带的根当成可信。证书缺失、过期、未知链或撤销信息不达要求，严格档明确拒绝，不称破解。单张厂商 EKCert 不能认证应用的两个密钥。
2. **两个应用密钥来自同一受信 TPM。** 用 Windows 实体机核对已有 CNG PCP 容器能否由可信 AK 分别证明 `K_sign` 与 `K_wrap`。校验 EK 到 AK 的信任关联、两把规范 SPKI 与 TPM 对象 Name、用途、TPM 内生成和不可迁移属性。不要根据普通 CNG 打开密钥成功或用户自报 `keySource` 判定硬件可信。微软 `NCryptCreateClaim`/ `NCryptVerifyClaim` 的 VBS 示例不是 OEM TPM 链的实现。具体工具只在实体兼容互通后选定。
3. **新鲜性是附加要求。** 已独立受信的预登记 AK 可以把硬件来源证明随两文件发送，但仍不能声称本次在场。需新鲜证据时，卖家须先给绑定订单席位、服务时限及同组密钥的一次性挑战，并在发证事务中消费。这可以通过既有订单通道多一步预发码，或另加离线挑战/回执文件。客户自己生成的时间或 nonce 不足。
4. **物理验收。** 至少两种实体 TPM 的 Win11 x64：普通账户、企业管控环境、真断网、同账户重启恢复、A 能用而 B/另一账户不能复用、缺 OEM 证书、非受信链、错公钥、重放和并发。记录误拒的分类和恢复，保持旧已提交许可/项目数据可访问，不清除密钥、安装器或客户文件。虚拟 TPM 和合成软件对照不算实体证据。

微软参考：[TPM Key Attestation](https://learn.microsoft.com/en-us/windows-server/identity/ad-ds/manage/component-updates/tpm-key-attestation)、[MS-WCCE Key Attestation](https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-wcce/adc2aab5-701b-4f91-9dc0-5615543712bf)、[PCPTool 参考](https://github.com/microsoft/TSS.MSR/blob/main/PCPTool.v11/inc/TpmAtt.h)、[NCryptCreateClaim](https://learn.microsoft.com/en-us/windows/win32/api/ncrypt/nf-ncrypt-ncryptcreateclaim)、[NCryptVerifyClaim](https://learn.microsoft.com/en-us/windows/win32/api/ncrypt/nf-ncrypt-ncryptverifyclaim)。
