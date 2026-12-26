# 论文要求分析 Worker

`auto-paper-requirement-analysis` 消费[课程同步 Worker](../course-sync/README.md) 保存的课程资料。Word 附件从私有 R2 读取并用 `word-extractor` 提取文字，考试和作业直接读取 D1 中的纯文本。两者都由 Workers AI 识别论文要求。服务不转换文件，不生成排版、封面或 PDF，也没有独立 Cron。

[课程页](../../apps/web/README.md)通过 SvelteKit 服务端的 `REQUIREMENT_ANALYSIS` Service Binding 读取结果。下载仍走 `COURSE_SYNC`。两个接口可能在不同时间读到同一份资料，页面同时核对课程、节点、来源类型、资料 ID 和 SHA-256。只有分析成功且 `requirement` 非空的资料才计入已获取的份数。

## 本地验证

使用仓库指定的 Node.js 和 pnpm 版本，在仓库根目录执行以下命令。构建脚本只生成产物，课程同步使用 Wrangler dry-run。

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm build
```

单独检查分析 Worker 可运行 `pnpm --dir workers/requirement-analysis run check`、`pnpm test:analysis`、`pnpm build:analysis`。保留了 `cloudflare.config.ts`、Vite Plus 和 `nodejs_compat`，类型由 `cf workers types` 生成。CI 对三个项目分别执行检查、测试及构建，无需部署凭据。

- 测试通过 Cloudflare Vitest 插件在 workerd 中运行。每个用例使用重置后的本地存储，加载同步 Worker 的同一套 D1 迁移。测试替换 AI 和队列生产者，用消息批次驱动消费与死信，无需登录或上传文档。
- `test/fixtures` 包含原创的中文二进制 DOC 和 DOCX。测试逐字比较题目、破折号、引号、数字、表格、脚注和提交信息。DOCX 特意把一个汉字放在 4 KiB 读取边界。原版 `word-extractor@1.0.4` 会把它解成替代字符，仓库的 [pnpm 补丁](../../patches/word-extractor@1.0.4.patch)在流上连续解码 UTF-8，并限制异常 ZIP 和 OLE 扇区链。升级依赖时需重跑这些测试。
- 本地工作树的 D1、R2 使用 `workers/course-sync/.wrangler/state`。以下命令只迁移本地数据库并在回环地址启动分析服务。启动后可在另一个终端访问 `GET /analyses`。

```sh
pnpm --dir workers/course-sync exec wrangler d1 migrations apply auto-paper-db --local
pnpm --dir workers/requirement-analysis run dev -- --host 127.0.0.1 --port 8791
```

本地开发默认关闭远程绑定。需要真实推理时，先确认有权把文档文字交给 Workers AI 处理，并完成 Cloudflare CLI 登录。将上面的启动命令加上前缀 `ANALYSIS_REMOTE_AI=1`，只有 AI 使用远程绑定。推理消耗账户额度。没有真实 AI 时，可用上述自动化测试验证正负结果和错误处理。

独立启动的两个本地开发进程不共享内存队列。若先在本地同步过课程，停止同步服务后再启动分析服务，使用补充分析或单份重分析触发本地队列。同步进程已发布但未被本地消费的任务可直接用单份重分析替换。不要用公网隧道暴露管理接口。

## 绑定与发布顺序

| 绑定                   | 资源或配置                                                                                                                                                                                                                                                                                                         |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `DB`                   | 现有 D1 `auto-paper-db`，沿用 [同步迁移目录](../course-sync/migrations/) 和原数据库 ID                                                                                                                                                                                                                             |
| `FILES`                | 现有私有 R2 `auto-paper-files`，只读原件                                                                                                                                                                                                                                                                           |
| `AI`、`ANALYSIS_MODEL` | [Workers AI](https://developers.cloudflare.com/workers-ai/configuration/bindings/) 及模型 ID，默认 [`@cf/google/gemma-4-26b-a4b-it`](https://developers.cloudflare.com/workers-ai/models/gemma-4-26b-a4b-it/)。在 `cloudflare.config.ts` 的文本绑定中更改模型，需要兼容所用的 Chat Completions 和 JSON Schema 参数 |
| `ANALYSIS_QUEUE`       | `auto-paper-requirement-analysis`，同步与分析 Worker 均可生产消息                                                                                                                                                                                                                                                  |
| 死信消费者             | `auto-paper-requirement-analysis-dlq`，由分析 Worker 消费。两个消费者均为单条、并发 1、最多重试 3 次                                                                                                                                                                                                               |

发布前确认两个队列已创建且没有冲突的消费者。先通过课程同步项目按顺序应用迁移至 [0003_assessment_content.sql](../course-sync/migrations/0003_assessment_content.sql)，再依次发布分析 Worker、同步 Worker、Web。根脚本分别为 `deploy:analysis`、`deploy:sync`、`deploy:web`。保持 `workersDev: false`、`previewUrls: false`，无需公网路由。上线后通过可信的内部调用方执行一次补充分析。

## 内部接口

以下命令用于已启动的本地服务。线上由可信 Worker 执行 `env.REQUIREMENT_ANALYSIS.fetch("https://requirement-analysis/analyses")` 等同路径请求。浏览器通过课程页表单提交范围，由 Web 服务端调用批量接口。

```sh
base=http://127.0.0.1:8791
curl -sS "$base/analyses"
curl -sS -X POST "$base/analyses/reanalyze?courseId=1"
curl -sS -X POST "$base/analyses/reanalyze"
curl -sS -X POST "$base/analyses/backfill"
curl -sS -X POST "$base/analyses/retry"
curl -sS -X POST "$base/courses/1/materials/2/3/reanalyze"
```

| 请求                                                              | 语义                                                                                                                                                           |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /analyses`                                                   | 当前目录中已获取的附件、考试和作业。每项包含 `courseId`、`nodeId`、`materialId`、`kind`、`sha256`、`status`、`attempts`、`error`、`updatedAt` 和 `requirement` |
| `POST /analyses/reanalyze`                                        | 手动提交当前目录中尚未分析、分析失败或成功但 `requirement` 为 null 的文档。可传 `?courseId=1` 限定课程。跳过已提取要求及所有排队中、执行中的任务               |
| `POST /analyses/backfill`                                         | 补齐当前版本缺失、投递失败或超时的任务。跳过成功结果，包括已判定没有要求的文档                                                                                 |
| `POST /analyses/retry`                                            | 批量重新投递当前版本的失败任务。额度恢复、对象修复后使用                                                                                                       |
| `POST /courses/:courseId/materials/:nodeId/:materialId/reanalyze` | 强制重新分析指定资料。`kind` 默认值为 `material`，考试和作业分别传 `?kind=exam` 和 `?kind=work`。同内容的资料共享新状态                                        |

POST 无需请求体。批量接口每页最多投递 100 个不同的哈希。202 响应中 `data.queued` 是实际投递数，若 `data.nextCursor` 非空，保留原课程范围并传入 `after=<nextCursor>` 继续，直至返回 null。即使当前页因并发提交而投递 0 条，也应按游标继续。单份重分析只返回投递数。成功响应为 `{ "ok": true, "data": ... }`。失败响应为 `{ "ok": false, "error": { "code": "..." } }`，400 表示参数错误，404 表示资源不存在，405 表示方法错误，503 表示队列投递失败（`QUEUE_SEND`）或分析表缺失（`ANALYSIS_SCHEMA_MISSING`），500 表示其他内部异常。

## 数据与幂等性

[分析表](../course-sync/migrations/0002_requirement_analysis.sql)以 `(sha256, version)` 为主键。每次同步在附件或任务正文写入后尝试创建分析任务。相同版本和内容只保留一份分析，文件名相同但内容变化时，新哈希不会命中旧结果。模型、提示词或提取规则改变且需要全量重算时，递增 [ANALYSIS_VERSION](src/schedule.ts)，先更新消费者，再更新生产者，最后补齐新版本。仅更换模型绑定不会自动清除缓存。

队列正文只有 `{ "taskId": "<UUID>" }`。批量接口按不同的 SHA-256 分页。D1 在一次条件写入内复核当前目录、课程范围、任务 ID 和可重试状态，只发送写入返回的任务。即使其他实例先完成一次重试，旧页面也不能再次替换新任务。同步和补充分析可立即重试明确投递失败的任务，对尚未确认发布的任务则先等待 1 分钟，避免覆盖其他生产者刚登记的任务。已排队或执行中超过 24 小时无进展的任务可通过补充分析或后续同步恢复。消费者检查目录、哈希、版本与尝试次数，重新计算 R2 原件或 UTF-8 正文的 SHA-256。重分析会更换 UUID，旧消息、旧死信和迟到的推理结果无法修改新任务。D1 保存考试和作业正文，不存 Word 提取文本或模型原始响应，错误只对外提供本地错误码。

| 状态                | 含义                                                                       |
| ------------------- | -------------------------------------------------------------------------- |
| `unanalyzed`        | 当前哈希和版本没有任务                                                     |
| `queued`、`running` | 等待消费或退避重试、正在处理                                               |
| `succeeded`         | 解析、模型调用和 Zod 校验完成。此时 `requirement: null` 才表示没有论文要求 |
| `failed`            | 确定性失败或已进入死信处理，尚无可用结论                                   |
| `unavailable`       | 仅用于读取响应，单条存储结果未通过校验（`INVALID_RESULT`），不影响其他附件 |

模型接收完整提取文本，温度为 0，关闭思考输出。按原文保留备选题目，允许自拟写入 `requirements`，保留内容、选题规则、论文结构、数量、限制和提交方式，忽略排版。未给出的信息使用空数组或 null。Zod 校验所有字段，核对题目来自原文，并检查明确的字数范围、参考文献篇数和查重率等数字是否保留。拒绝截断、拒答、空结果对象及非法 JSON。模型仍可能漏读或误判，页面保留原件供核对。

```json
{
	"requirement": {
		"titles": ["《社区治理——以东街为例》", "东街与西街的比较"],
		"requirements": ["任选 1 题", "3,000–5,000 字，查重率≤15%。", "参考文献至少 8 篇。"],
		"submissionLocation": "教务处",
		"submissionRecipient": "李老师",
		"submissionTime": "2026年12月31日 18:30 前"
	}
}
```

## 失败处理和免费计划

- `ANALYSIS_SCHEMA_MISSING` 表示当前绑定的 D1 缺少 `document_analyses` 表。核对两个 Worker 的 D1 绑定与目标环境中的 `0002_requirement_analysis.sql` 迁移记录。服务端仅记录路径、错误码及迁移名等诊断信息，单条解析异常按课程、节点和附件 ID 定位。
- 原件上限与同步端一致，为 16 MiB。DOCX 最多 4096 个 ZIP 条目，解析的 XML 部件合计最多 8 MiB。解析失败或空文本记为 `PARSE_FAILED`，校验不符记为 `HASH_MISMATCH`。图片中的文字无法直接提取。提取文本超过 220,000 个 UTF-8 字节时返回 `DOCUMENT_TOO_LONG`，避免截断后误判。复杂文档仍可能触及 [Workers CPU 或内存限制](https://developers.cloudflare.com/workers/platform/limits/)。
- `AI_INPUT`、`AI_CONFIGURATION` 需要检查模型参数和访问权限。按 [Workers AI 错误表](https://developers.cloudflare.com/workers-ai/platform/errors/)，3036 记为 `AI_QUOTA` 并停止该任务的自动重试。[免费额度](https://developers.cloudflare.com/workers-ai/platform/pricing/)为每日 10,000 Neurons，与同步验证码等推理共享，UTC 00:00 重置。额度恢复后调用重试接口。
- 3040 记为 `AI_BUSY`，单独的 HTTP 429 不足以判定额度耗尽。临时拥塞、120 秒超时、服务异常、`AI_RESPONSE`、R2 读取失败和对象暂缺按 15、30、60 秒的间隔重试。D1 异常延迟 30 秒重投。重试耗尽后由[死信队列](https://developers.cloudflare.com/queues/configuration/dead-letter-queues/)消费者标记失败并保留最近的错误码，缺失时记为 `DEAD_LETTER`。
- `QUEUE_SEND` 表示发布失败。同步端会在重试时补发，原件仍可下载。排查时不要将文件、敏感提交信息、凭据或模型响应写入日志。
