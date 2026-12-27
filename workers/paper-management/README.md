# 论文管理 Worker

`auto-paper-paper-management` 使用 [cloudflare.config.ts](cloudflare.config.ts) 绑定现有的 D1 `auto-paper-db` 和私有 R2 `auto-paper-files`。关闭 workers.dev、预览地址和远程开发绑定，无公网路由、AI、队列、定时任务或 Durable Object。[课程页](../../apps/web/README.md#论文管理)通过 `PAPER_MANAGEMENT` 调用，例如 `env.PAPER_MANAGEMENT.fetch("https://paper-management/papers")`。

## 本地验证

在仓库根目录执行以下命令。开发服务监听 `127.0.0.1:8793`，共用根目录的 `.cloudflare/state/` 和 `.cloudflare/registry/`。测试使用 workerd 的隔离存储。

```sh
pnpm db:migrate:local
pnpm check:paper
pnpm test:paper
pnpm build:paper
pnpm dev:paper
```

发布前先在目标数据库应用 [0004_paper_management.sql](../../migrations/0004_paper_management.sql)，再执行 `pnpm deploy:paper` 和 `pnpm deploy:web`。

## 内部接口

只处理最近一次已发布课程目录中的正整数课程 ID。JSON 响应为 `{ "ok": true, "data": ... }` 或 `{ "ok": false, "error": { "code": "...", "message": "..." } }`。下载成功时直接返回 ZIP。

| 方法与路径                     | 行为                                                                                                                                                           |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /papers`                  | 返回当前各课程的 `courseId`、`submitted`、`submittedAt` 和 `paper`。无论文时为 `null`，有论文时提供 `title`、`fileName`、`version`、`uploadedAt`、`pdfReady`。 |
| `POST /courses/:id/submission` | 提交 JSON `{"submitted":true}` 或 `{"submitted":false}`。重复勾选保留原时间，取消后时间清空。                                                                  |
| `GET /requirements.zip`        | 只读导出当前未提交、没有论文记录且要求完整的课程。无可导出课程时返回 409。                                                                                     |
| `POST /courses/:id/paper`      | 每门一次 multipart/form-data 请求，含一个 `markdown` 文件和零到多个 `images` 文件。各图片字段只使用图片文件名。                                                |
| `GET /courses/:id/paper`       | 返回 `paper-{courseId}.zip`，包括原始 Markdown、同名图片目录（有图时）和含最终标题、版本的清单。缺少任一资源时报错。                                           |
| `DELETE /courses/:id/paper`    | 确认当前版本后删除论文、图片和当前 PDF，保留课程提交状态。                                                                                                     |

批量上传不发送确认头。已有论文、已提交的课程必须在卡片内单独确认，重新上传和删除都使用 `X-Confirm-Paper: <当前版本>`，已提交但尚无论文的上传用 `X-Confirm-Paper: none`。缺少确认或版本冲突返回 409，需刷新核对。无效源文件返回 400，超限返回 413，当前课程或源文件不存在返回 404。

## 需求与导入格式

导出按当前同步批次、资料 SHA-256 和分析版本读取附件、考试、作业的结果。若同课任何来源未就绪、下载或分析失败、结果结构无效，整门跳过并通过 `X-Skipped-Courses` 返回课程 ID。分析成功但没有论文任务的资料不会影响其他来源。如果全课没有可导出的题目或要求，ID 列在 `X-Empty-Courses`。两个响应头均以逗号分隔，课程页会分别提示。

`requirements.zip` 含 `AGENTS.md`、`manifest.json` 和每门一个 Markdown。文件只列标题候选与论文要求，以分隔线区分来源，不写提交时间、地点或接收人。清单示例为

```json
{
	"courses": [
		{ "courseId": 101, "fileName": "管理学原理.md" },
		{ "courseId": 102, "fileName": "管理学原理-102.md" }
	]
}
```

文件名会替换非法字符，避开保留名和重名。请保留清单和文件名，用正式论文替换需求。批量导入优先按清单匹配，清单有误时不猜测关联。无清单时仅匹配唯一且同名的课程。单门操作已明确目标课程，可单独选择任意有效文件名的 Markdown，若附清单则须匹配目标 ID。

- 选择目录或 ZIP 时，所有 Markdown 和清单放在同一层。允许共同的外层目录。浏览器限制为 500 项，输入和解压总量各不超过 64 MiB，清单不超过 1 MiB。后端只接收单门解压后的源文件。
- 每门限一个 UTF-8 Markdown（最多 1 MiB），须有非空正文和唯一的一级标题。保留原文、换行和图片相对路径。只接受直接放在同名目录下的 PNG、JPEG 图片，例如 `![框架](./管理学原理/framework.png)`。不能使用远程地址、绝对路径、目录穿越、Base64 或 HTML 图片。缺图、重复图片或未引用的图片均会被拒绝。
- 每门最多 20 张图，每张最多 5 MiB。源文件合计最多 16 MiB，含表单开销的请求最多 17 MiB。

上传和 PDF 生成共用 [paper-source](../../packages/paper-source/markdown.ts) 校验原文。上传不符合规范的论文时，服务返回具体错误，不写入 R2。旧版本若不符合规范，请下载源文件按以下要求修改后重新上传。

- 按顺序提供唯一的 `# 论文标题`、`摘要：内容`、`关键词：词语；词语`、正文、`## 参考文献` 及条目。章节使用 `##`、`###`、`####`，不要跳级或添加章节编号。`## 结论` 和参考文献不编号。
- 单独成段的图片描述只写图名。每个 GFM 表格前写独立的 `表：表名` 段落。每张图、每个表下方都要写 `资料来源：内容`。图表编号由生成服务添加。
- 文献以 `[1]`、`[2]` 等从 1 开始连续编号，每条占一行，并提供 `[J]`、`[D]`、`[M]` 等文献类型。正文引用写作 `[1]` 或 `[1][2]`，必须和文献编号双向对应。服务检查结构与编号，文献及数据的真实性须由作者核实。篇幅、关键词数量、文献数量等遵循各课要求。
- 使用纯文本段落，不使用原始 HTML、手动缩进、加粗、列表、代码或其他排版语法。网址可写成纯文本，不访问外部资源。

## 版本、清理与后续读取

`courses.submitted` 与 `submitted_at` 只记录手动标记，均与上传、删除、下载和同步独立。是否上传由 `papers` 中是否存在对应 `course_id` 判断。

上传先将所有对象写入 `papers/{courseId}/{version}/`，版本使用独立 UUID。确认目录、提交状态和旧版本未改变后，才在 D1 中切换当前记录。写入失败或并发冲突会回收未发布的对象。D1 响应丢失时先核对当前版本，避免误删已发布文件。替换成功或删除记录后，只清理旧版本记录中列出的源文件及对应的 `paper.pdf`。R2 删除失败会重试一次，仍失败则记录版本前缀，管理员可核对 D1 后清理遗留对象。

后续服务可一次下载单门源文件包，从清单读取 `title`、`version`、`fileName`，按原始相对路径读取 Markdown 和图片。若直接使用存储绑定，`papers.markdown_key` 对应源文件，`sha256` 为其 SHA-256，`assets` 是以去掉 `./` 并解码后的图片相对路径为键、以 `{ "key": "...", "sha256": "..." }` 为值的 JSON 对象。时间使用 D1 的 UTC 时间。[论文生成服务](../paper-generation/README.md) 按版本将 PDF 写入 `papers/{courseId}/{version}/paper.pdf`。课程列表的 `pdfReady` 仅检查该版本 PDF 的存在性，单次 R2 检查失败时为 false，不影响源文件下载。
