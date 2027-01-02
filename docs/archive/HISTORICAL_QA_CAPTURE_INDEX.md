# 历史 QA 截图归档索引

> status: archive
>
> 原始证据固定在提交 `ccbf3d9548e55375288b249a8d5a69726f6990f7`，不是当前版本重新验收的证据。原验收结果、断言和执行日志保持不变。

| 原路径（固定历史链接） | 跟踪文件数 | 原始字节数 |
| --- | ---: | ---: |
| [ui-optimization-capture](https://github.com/fanke52013141-cmd/free-creation/tree/ccbf3d9548e55375288b249a8d5a69726f6990f7/artifacts/ui-optimization-capture) | 129 | 77125743 |
| [node-matrix-2026-09-19](https://github.com/fanke52013141-cmd/free-creation/tree/ccbf3d9548e55375288b249a8d5a69726f6990f7/artifacts/node-matrix-2026-09-19) | 86 | 32169442 |
| [node-matrix-2026-09-23T05-25-40-387Z](https://github.com/fanke52013141-cmd/free-creation/tree/ccbf3d9548e55375288b249a8d5a69726f6990f7/artifacts/node-matrix-2026-09-23T05-25-40-387Z) | 25 | 10012647 |

历史报告中的本地 `shotDir` 等原始运行信息保持原样；路径对应关系见上表。

另存的独立 ZIP 备份已对上述 240 个文件逐项核验，大小 115006265 字节，SHA-256 `abba3c044dbb4331180661c156a8d89d54466c6e3ba656798065b3862d400e7c`；独立校验清单 SHA-256 `abf0d0fcb486c844ab94b6071f3a334c6e6952ca3125945957fbd5fd7176d888`。备份不作为主分支的新增二进制文件。

## 本地恢复

日常使用保留于 `artifacts/` 的截图脚本可以重新生成证据。若要使用历史 UI 截图执行旧版 `artifacts/package-ui-captures-to-desktop.ps1`，可用 Git 归档原目录（从已克隆的仓库根目录运行）：

```sh
git archive --format=zip --output=artifacts/historical-ui-capture.zip ccbf3d9548e55375288b249a8d5a69726f6990f7 artifacts/ui-optimization-capture
```

将 ZIP 解压到仓库根目录、保留原相对路径，即可让旧脚本读取它所需的 PNG 和 manifest。恢复的本地产物不需要重新加入 Git；此操作不能替代当前版本截图或验收。
