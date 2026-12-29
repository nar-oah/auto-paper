# 课程同步 Worker

`auto-paper-course-sync` 供 SvelteKit 服务端通过 `COURSE_SYNC` 调用。它同步在读课程，把 DOC、DOCX 原件存进私有 R2，把考试和作业的题目正文存进 D1，统一向[论文要求分析 Worker](../requirement-analysis/README.md) 的队列投递任务。**候选数包含封面和普通资料，课程是否获得论文要求以分析结果为准。**

## 本地检查

以下命令在仓库根目录执行。已有本地数据时，先按[存储迁移说明](../../README.md#d1-与本地存储)保留旧数据。

```sh
pnpm install --frozen-lockfile
pnpm --dir workers/course-sync run check
pnpm test:sync
pnpm build:sync
```

`check` 使用 `pnpm exec cf workers types` 生成本地类型，再检查源码、测试及配置。Cloudflare Vitest 插件在 workerd 中运行测试，逐例重置隔离存储并加载[根目录迁移](../../migrations/)。学校请求、模型和队列生产者使用模拟实现，无需真实凭据。测试覆盖消费、重试和死信，开发数据库不受影响。

仅检查本地 HTTP 和 D1 时，先执行 `pnpm db:migrate:local`，再执行 `pnpm dev:sync`。即使没有配置学校 Secrets，也可以在另一个终端执行 `curl -fsS http://127.0.0.1:8787/courses`。两个 Worker 及 Web 的启动顺序见[本地联调](../../README.md#本地联调)。

## 配置与真实联调

| 名称                             | 来源与用途                                                                                                                                                          |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DB`                             | D1 数据库 `auto-paper-db`，保存课程、附件元数据、考试和作业正文、批次、任务和脱敏错误                                                                               |
| `FILES`                          | 私有 R2 存储桶 `auto-paper-files`，保存原件                                                                                                                         |
| `SYNC_QUEUE`                     | 主队列 `auto-paper-course-sync`，重试耗尽后进入 `auto-paper-course-sync-dlq`                                                                                        |
| `ANALYSIS_QUEUE`                 | 仅生产消息到 `auto-paper-requirement-analysis`，分析 Worker 负责消费和处理分析死信                                                                                  |
| `AI`                             | Workers AI，只接收验证码图片及识别提示                                                                                                                              |
| `CAPTCHA_MODEL`                  | `cloudflare.config.ts` 的非敏感变量，默认使用 [Gemma 4](https://developers.cloudflare.com/workers-ai/models/gemma-4-26b-a4b-it/)（`@cf/google/gemma-4-26b-a4b-it`） |
| `STUDENT_ID`、`STUDENT_PASSWORD` | 学校账号与密码，使用 Secrets                                                                                                                                        |
| `SESSION_KEY`                    | 高熵随机 Secret，UTF-8 编码至少 32 字节，所有消费者使用同一个值                                                                                                     |

**真实全量同步（含首页“同步课程”和 `verify:sync`）可能开始尚未作答的考试或作业，触发学校的计时。** 测试请优先使用上面的 Vitest 模拟环境。真实联调会访问学校、消耗 Workers AI 额度，并将同步结果写入本地 D1 和 R2。

1. 已有 `workers/course-sync/.dev.vars` 时保留原文件。首次配置可运行 `cp -n workers/course-sync/.dev.vars.example workers/course-sync/.dev.vars`，再填写三个 Secret。新建本地密钥可用 `openssl rand -base64 32`，请勿在同步中途轮换密钥。
2. 运行 `pnpm db:migrate:local`。如需分析同步得到的文件，先阅读[分析 Worker 的本地验证说明](../requirement-analysis/README.md#本地验证)，启动分析消费者。使用同一工作树的根脚本，让两个进程共享 D1、R2 和开发注册目录。
3. 完成 Cloudflare CLI 授权后，执行 `SYNC_REMOTE_AI=1 pnpm dev:sync`。仅 AI 使用远程绑定。请勿提交本地 Secrets、`.cloudflare/`、下载的文件或包含个人数据的日志。
4. 在另一个终端运行 `pnpm verify:sync`。脚本向本机已启动的同步服务提交一次同步，轮询最多 30 分钟，并核对课程数、批次 ID 和各课程状态。仅全部成功时退出码为 0。指定其他端口时，启动和校验命令都追加 `--port 8788` 等相同参数。只启动服务可以手动检查接口，不会自动提交同步。

旧联调脚本的 `--serve` 由 `pnpm dev:sync` 取代。需要独立的本地凭据时，在同步 Worker 目录使用 `.dev.vars.<mode>` 并通过 `pnpm dev:sync --mode <mode>` 选择。校验脚本不再读取 `SCHOOL_VARS` 或 Cloudflare 令牌，也不提供 `--rest` 代理。真实推理统一使用 Worker 的 AI 绑定。

### 验证码推理与排查

Worker 把学校返回的原始 PNG 编为 `data:image/png;base64,...`，在同一条 `user` 消息的 `content` 数组中发送文字提示和 `image_url.url`。实测图片为 90×40，无需放大。Gemma 使用 `temperature: 0`、`chat_template_kwargs.enable_thinking: false`、`max_completion_tokens: 16`。从 `choices[0].message.content` 去除首尾空白，只提交四位 ASCII 字母或数字，保留大小写。模型耗时上限为 20 秒。

按 [Workers AI 价格](https://developers.cloudflare.com/workers-ai/platform/pricing/)，免费计划每天共享 10,000 Neurons，UTC 00:00（北京时间 08:00）重置。Gemma 4 每百万输入和输出 token 分别消耗 9,091 和 27,273 Neurons。图片也计入输入，实际用量以控制台为准。[本地远程推理同样计费并受限流约束](https://developers.cloudflare.com/workers-ai/platform/limits/)。一次登录最多读三张图，每次未读出有效文本或学校拒绝验证码后都在同一 CookieJar 中取新图。模型调用、额度、响应结构或凭据错误会停止该平台的登录，其他平台继续处理。

绑定超时时，检查 Cloudflare 授权以及开发机的 DNS、HTTPS 路由和代理配置。

| 错误码                                                   | 排查方式                                                                                                                                                    |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CAPTCHA_BINDING`、`CAPTCHA_TIMEOUT`、`CAPTCHA_MODEL`    | 分别检查绑定是否存在、请求是否超时、其他推理异常。若 Cloudflare 返回符合格式的 reference，日志仅保留该标识和本地错误码                                      |
| `CAPTCHA_QUOTA`、`CAPTCHA_BUSY`                          | [Cloudflare 错误表](https://developers.cloudflare.com/workers-ai/platform/errors/)中 3036 表示当天免费额度用尽，3040 表示暂时无容量。单凭 HTTP 429 无法区分 |
| `CAPTCHA_ACCESS`、`CAPTCHA_UNAVAILABLE`、`CAPTCHA_INPUT` | 检查账户权限、模型协议和套餐，核实模型 ID 是否可用，再核对 PNG 和输入参数                                                                                   |
| `CAPTCHA_RESPONSE`                                       | 模型返回结构异常，核对 `choices[0].message.content` 是否为字符串。                                                                                          |
| `CAPTCHA_UNREADABLE`、`CAPTCHA`                          | 三次都没读出合规结果，或学校拒绝过验证码且三次内未能登录。核对图片、时效及 Cookie 更新                                                                      |
| `CREDENTIALS`、`LOGIN_UNKNOWN`                           | 学校拒绝账号密码，或登录未取得有效会话。支持从相对和绝对跳转地址提取 token。不要输出登录正文                                                                |

## 手动同步和内部接口

在另一个终端执行以下命令。将返回的批次 UUID 和列表中的实际数字 ID 填入变量。示例下载将内容丢弃，只打印响应头，避免把私人文件写进仓库。

```sh
base=http://127.0.0.1:8787
curl -i -X POST "$base/sync"
curl -sS "$base/sync/latest"
run_id='替换为批次 UUID'
curl -sS "$base/sync/$run_id"
curl -sS "$base/sync/$run_id/errors"
curl -sS "$base/courses"
course_id=1
curl -sS "$base/courses/$course_id/materials"
node_id=2
material_id=3
curl -sS -D - -o /dev/null "$base/courses/$course_id/materials/$node_id/$material_id/file"
```

| 请求                                                  | 返回值                                                                                                                                  |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /sync`                                          | 无请求体。创建批次并投递发现任务，202 返回 `data.id`。已有运行中的批次时返回 409（`SYNC_IN_PROGRESS`）和 `error.id`                     |
| `GET /sync/latest`、`GET /sync/:id`                   | 批次 ID、状态、课程总数、处理数、成功数、失败数、时间、错误码及 `platformErrors`（含 `source` 和 `code`）                               |
| `GET /sync/:id/errors`                                | 按记录顺序返回任务、课程、节点、资料来源和 ID、错误码及时间。无对应上下文的 ID 为 null                                                  |
| `POST /courses`                                       | multipart 表单含 `name` 和一份 `file`（DOC 或 DOCX，最多 16 MiB）。201 返回 `id`、`source` 和 `analysisWarning`                         |
| `GET /courses`                                        | 每门当前课程的 `id`、`name`、`source`、`lastRunId`、`updatedAt`、`syncStatus`、`candidateCount`                                         |
| `GET /courses/:id/materials`                          | 当前批次的候选资料。`kind` 为 `material`、`exam` 或 `work`，`id` 为对应列表行 ID。考试和作业返回纯文本 `content`，文件名和扩展名为 null |
| `GET /courses/:id/materials/:nodeId/:materialId/file` | 仅对当前批次已下载的 Word 附件返回原件流。使用私有缓存策略及附件下载响应头                                                              |

JSON 成功响应包含 `ok: true` 和 `data`，失败格式为 `{"ok":false,"error":{"code":"..."}}`。参数无效返回 400，资源不存在返回 404，方法不符返回 405，内部故障返回 500。时间使用 UTC。接口不返回 Cookie、token、加密会话、学校原始下载地址或 R2 Key。

批次状态为 `running`、`succeeded`、`partial` 或 `failed`。课程任务状态为 `queued`、`running`、`succeeded` 或 `failed`。课程列表发布后，候选数随本批次进度增加，包含 `downloaded` 和 `failed` 两类记录。每个平台单独使用最近成功取得的课程列表。地址、登录或课程列表获取失败时保留该平台上次的目录。单门课的资料同步失败时保留上次已下载的原件及其分析关联。成功更新的目录会隐藏该平台已移除的课程。

手动添加会随机分配正整数课程 ID，冲突时重试。原件按相同路径写入 R2，D1 中的课程和资料共用固定的 `manual` 记录，不计入同步历史和进度。自动分析复用原有按哈希去重的队列。`analysisWarning: true` 表示课程已保存，请在课程卡片中重新分析。

首页的“同步课程”通过 SvelteKit Server Action 调用现有绑定。Service Binding URL 的主机名仅用于构造请求，浏览器不直连此 Worker。请在站点入口限制访问权限。

```ts
import { env } from "cloudflare:workers";

const response = await env.COURSE_SYNC.fetch("https://course-sync/sync", {
	method: "POST",
});
const result = await response.json();
```

## 任务、存储和故障处理

- D1 部分唯一索引限制同一时间只有一个运行中的批次。`POST /sync` 和 `GET /sync/latest` 都会检查运行中的批次。若超过两小时没有进展，系统会将批次标为失败，记录 `SYNC_TIMEOUT`，清除会话并释放同步锁。
- 每个新批次先用 Microlink 读取学校官网（`https://www.bjbuft.edu.cn/index.htm`）公布的三个 HTTPS 地址，超时 45 秒。遇到限流、请求失败或响应格式错误时，立即从同一官网页面按链接文字提取地址，超时 15 秒。两种方式都失败才记录 `PLATFORM_DISCOVERY` 并通过队列重试。单个地址缺失或无效记录 `INVALID_PLATFORM_URL`，其他平台照常登录。
- `online`、`labor`、`publicWelfare` 使用同一套凭据和独立的 tough-cookie 会话。课程按 `(source, remote_id)` 匹配。学校请求使用远端 ID，D1 关联、文件路径和页面使用稳定的本地 ID。域名变化不影响匹配。
- 通过 SHA-256 将高熵 `SESSION_KEY` 转为 AES-256 密钥，再用 AES-GCM、随机 12 字节 IV 和包含批次 ID、平台标识的附加认证数据加密平台地址、CookieJar 与 token。每次保存更新密文，结束时清空。队列消息只含任务 UUID 和进度版本。
- 同一节点分别检查 `tabFile`、`tabExam` 和 `tabWork`，只处理严格为 `true` 的入口。考试和作业从列表链接提取 `examId` 或 `workId`，只读取可开始（`flag=0`）和进行中（`flag=1`）的任务。仅在可开始且入口页显示有效的开始按钮时请求开始，结果不确定时不重发。不会答题、提交或访问题目正文中的链接。
- 考试和作业每项预留最多 4 次学校请求、2 次 D1 写入及 4 次分析投递和异常处理操作。开始前先保存游标标记，防止消息重投时重复开始。正文按 UTF-8 计算 SHA-256 和大小，直接进入分析，无需 Word 解析或 R2。
- 章节或资料接口明确返回 `status: false` 且提示“课程已结束”时，停止读取该课剩余节点，保留课程并按处理完成计数。没有附件节点的课程也正常完成。其他缺少列表或分页信息的异常仍记录为 `INVALID_RESPONSE`。
- 课程清单和课程任务在一次 D1 事务中写入，每次最多投递 100 门。主队列保持 `maxBatchSize=1`、`maxConcurrency=1`。续接先入队再提交新进度，依赖主队列串行消费，请勿独立提高并发。旧版本和已完成任务的重复消息会被忽略。
- 每次扫描按 28 次操作分配预算，额外预留登录、状态、排队和汇总开销。每个 Word 候选按最多 3 次 GET、2 次 R2 操作、1 次附件写入和 4 次分析投递及异常记录操作预留预算。大课程保存节点列表、当前节点、页码和页内偏移。页中续接会重读当前页，若学校在同步途中变更分页顺序，可能漏项或重复读取，可再次同步核对。参见 [Workers 限制](https://developers.cloudflare.com/workers/platform/limits/)、[D1 限制](https://developers.cloudflare.com/d1/platform/limits/)及 [Queues 限制](https://developers.cloudflare.com/queues/platform/limits/)。
- 先按文件名与路径后缀筛选 Word 附件，明确为其他格式的文件直接略过。两处均无后缀或后缀冲突时记录 `FILE_TYPE_UNKNOWN` 并跳过。下载仅访问对应平台可注册域名下的 HTTPS `s3` 子域名，逐跳校验最多两次重定向。`Referer` 只含平台根地址，不携带学校登录头。单文件限制 16 MiB，下载超时 30 秒。文件内容不做 Word 结构解析。
- 每批次重新下载。R2 路径为 `requirements/{courseId}/{nodeId}/{materialId}/{sha256}.{extension}`。同一附件内容未变时复用对象，有变化时写入新对象并更新 D1。旧版对象暂不自动清理。
- 候选资料成功写入 D1 后按 SHA-256 和分析版本申请任务，队列仅接收任务 UUID。同内容的资料共用结果。投递失败时游标保留待发哈希及资料标识，下次重试先补发，避免重复获取。重试耗尽会在同步错误列表记录 `ANALYSIS_QUEUE_SEND`，保留原件或正文并继续处理后续资料。可通过分析服务补发，下一次同步也会重新投递 `QUEUE_SEND` 任务。同步状态与分析状态独立。
- 会话失效时每个课程任务最多重新登录一次。网络和存储瞬时错误按消息有限退避重试，最多重试 3 次。附件重试用尽后记录失败并继续扫描。仍无法处理的消息由死信消费者结束任务并汇总。所有平台均不可用时批次失败。错误接口只提供本地定义的代码。
- 排查时优先检查 `CONFIGURATION`、`SESSION_KEY_INVALID`、`CREDENTIALS`、`CAPTCHA` 和 `CAPTCHA_MODEL`。若出现 `NETWORK`、`INVALID_RESPONSE`、`UNSAFE_DOWNLOAD_URL` 或 `FILE_TOO_LARGE`，分别检查网络、响应结构、允许的附件域名或文件体积。请勿记录完整登录响应、凭据或原始文件。

## 部署说明

仅在准备发布时，在根目录通过 `pnpm db:list:remote` 核对待执行迁移，再用 `pnpm db:migrate:remote` 应用。复用现有 D1、R2、主队列、死信队列、AI 与 Secrets。确认消费者没有冲突，并按分析 Worker、同步 Worker、Web 的顺序发布。同步 Worker 的根脚本为 `pnpm deploy:sync`。

发布前等待当前同步结束，确认共享 D1 已应用[全部迁移](../../migrations/)，分析队列及其消费者已就绪。分析版本变更后同时更新两个 Worker。保持 `workersDev: false`、`previewUrls: false`、R2 私有且不添加公网路由。课程同步仅由 `POST /sync` 手动触发。
