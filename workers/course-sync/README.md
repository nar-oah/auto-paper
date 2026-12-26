# 课程同步 Worker

`auto-paper-course-sync` 供 SvelteKit 服务端通过 `COURSE_SYNC` 调用。它同步在读课程，把 DOC、DOCX 原件存进私有 R2，把考试和作业的题目正文存进 D1，统一向[论文要求分析 Worker](../requirement-analysis/README.md) 的队列投递任务。**候选数包含封面和普通资料，课程是否获得论文要求以分析结果为准。**

## 本地检查

先在仓库根目录安装锁定的依赖，然后进入 Worker 目录。下文命令均在此目录执行。

```sh
pnpm --filter course-sync install --frozen-lockfile
cd workers/course-sync
pnpm check
pnpm exec vitest run
pnpm exec wrangler d1 migrations apply auto-paper-db --local
pnpm exec wrangler deploy --dry-run --outdir .wrangler/dry-run
```

`pnpm check` 分别检查源码及测试。Vitest 使用本地 workerd、D1 和 R2，逐例重置测试存储并执行迁移。测试拦截学校请求，替换模型和队列生产者，用模拟消息批次驱动消费、重试和死信处理。无需真实账户。测试数据库与 Wrangler 开发数据库相互独立。

仅验证本地 HTTP、D1 和队列接线时，可以用空的示例配置启动服务。

```sh
pnpm exec wrangler dev --local --env-file .dev.vars.example --ip 127.0.0.1 --port 8787
```

此时提交 `POST /sync` 应收到 202，随后批次以 `SESSION_KEY_INVALID` 结束。此模式下不调用学校或 AI。停止服务后再切换到真实联调。

## 配置与真实联调

| 名称                             | 来源与用途                                                                                                                                                    |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DB`                             | D1 数据库 `auto-paper-db`，保存课程、附件元数据、考试和作业正文、批次、任务和脱敏错误                                                                         |
| `FILES`                          | 私有 R2 存储桶 `auto-paper-files`，保存原件                                                                                                                   |
| `SYNC_QUEUE`                     | 主队列 `auto-paper-course-sync`，重试耗尽后进入 `auto-paper-course-sync-dlq`                                                                                  |
| `ANALYSIS_QUEUE`                 | 仅生产消息到 `auto-paper-requirement-analysis`，分析 Worker 负责消费和处理分析死信                                                                            |
| `AI`                             | Workers AI，只接收验证码图片及识别提示                                                                                                                        |
| `CAPTCHA_MODEL`                  | `wrangler.jsonc` 的非敏感变量，默认使用 [Gemma 4](https://developers.cloudflare.com/workers-ai/models/gemma-4-26b-a4b-it/)（`@cf/google/gemma-4-26b-a4b-it`） |
| `STUDENT_ID`、`STUDENT_PASSWORD` | 学校账号与密码，使用 Secrets                                                                                                                                  |
| `SESSION_KEY`                    | 高熵随机 Secret，UTF-8 编码至少 32 字节，所有消费者使用同一个值                                                                                               |

**真实全量同步（含 `verify:sync`）可能开始尚未作答的考试或作业，触发学校的计时。** 测试请优先使用上面的 Vitest 模拟环境。真实联调会访问学校、消耗 Workers AI 额度，并将同步结果写入本地 D1 和 R2。

1. 若没有本地文件，执行 `cp -n .dev.vars.example .dev.vars`。在本地填写三个 Secret。新建本地密钥时可用 `openssl rand -base64 32` 生成，勿提交、粘贴到日志或与其他服务共用。切勿在批次运行期间轮换密钥。
2. 确认已执行本地 D1 迁移。需要真实 AI 时，让 Wrangler 使用已授权的 Cloudflare 账户，执行 `pnpm exec wrangler dev --ip 127.0.0.1 --port 8787`。检查启动输出中 D1、R2、Queues 均为本地资源。AI 需要[远程绑定支持](https://developers.cloudflare.com/workers/development-testing/bindings-per-env/)，不要使用整个 Worker 的 `--remote` 开发模式。
3. 按下文手动同步，核对课程数、候选数、错误和下载原件。真实联调与模拟测试分开执行。请勿提交 `.dev.vars`、`.wrangler/`、下载的文件或包含个人数据的调试输出。

修改模型或绑定后，执行 `pnpm exec wrangler types --env-file .dev.vars.example` 更新类型，再运行检查及测试。

### 验证码推理与排查

Worker 把学校返回的原始 PNG 编为 `data:image/png;base64,...`，在同一条 `user` 消息的 `content` 数组中发送文字提示和 `image_url.url`。实测图片为 90×40，无需放大。Gemma 使用 `temperature: 0`、`chat_template_kwargs.enable_thinking: false`、`max_completion_tokens: 16`。从 `choices[0].message.content` 去除首尾空白，只提交四位 ASCII 字母或数字，保留大小写。模型耗时上限为 20 秒。

按 [Workers AI 价格](https://developers.cloudflare.com/workers-ai/platform/pricing/)，免费计划每天共享 10,000 Neurons，UTC 00:00（北京时间 08:00）重置。Gemma 4 每百万输入和输出 token 分别消耗 9,091 和 27,273 Neurons。图片也计入输入，实际用量以控制台为准。[本地远程推理同样计费并受限流约束](https://developers.cloudflare.com/workers-ai/platform/limits/)。一次登录最多读三张图，每次未读出有效文本或学校拒绝验证码后都在同一 CookieJar 中取新图。模型调用、额度、响应结构或凭据错误立即停止批次。

完成本地迁移、填写 `.dev.vars` 并登录 Wrangler 后，可以直接运行以下验证。先停止使用同一份本地存储的开发服务器。每条验证命令会启动本地 Worker、提交一次同步、轮询至终态，并检查本批次课程数和状态。仅 `succeeded` 且课程核对通过时退出码为 0。

```sh
# 测试实际 AI 绑定
pnpm run verify:sync

# 仅在需要对照或预览域名不可达时使用同一账户的 Workers AI REST
pnpm run verify:sync --rest
```

若绑定超时而 REST 成功，检查本机到 `*.workers.dev` 的 DNS、HTTPS 路由和代理，确保网络配置也覆盖 workerd。Wrangler 能访问 `api.cloudflare.com` 只验证了 API 链路。临时需要手动调用内部接口时，运行 `pnpm run verify:sync --rest --serve`，在 `127.0.0.1:8787` 按下文操作，按 Ctrl+C 停止。此模式不会自动创建批次。

`--rest` 只在本地脚本中启用，通过 Wrangler 当前授权访问 [Workers AI REST API](https://developers.cloudflare.com/workers-ai/get-started/rest-api/)，仅向模型发送图片和提示。多账户时用 `CLOUDFLARE_ACCOUNT_ID` 指定账户。凭据留在本地 Node 进程内，无需向 Worker 添加 Cloudflare 密钥。生产入口始终使用 [AI 绑定](https://developers.cloudflare.com/workers-ai/configuration/bindings/)，不会自动改走 REST 或重复收费。

| 错误码                                                   | 排查方式                                                                                                                                                    |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CAPTCHA_BINDING`、`CAPTCHA_TIMEOUT`、`CAPTCHA_MODEL`    | 分别检查绑定是否存在、请求是否超时、其他推理异常。可按上文对照两条链路。若 Cloudflare 返回符合格式的 reference，日志仅保留该标识和本地错误码                |
| `CAPTCHA_QUOTA`、`CAPTCHA_BUSY`                          | [Cloudflare 错误表](https://developers.cloudflare.com/workers-ai/platform/errors/)中 3036 表示当天免费额度用尽，3040 表示暂时无容量。单凭 HTTP 429 无法区分 |
| `CAPTCHA_ACCESS`、`CAPTCHA_UNAVAILABLE`、`CAPTCHA_INPUT` | 检查账户权限、模型协议和套餐，核实模型 ID 是否可用，再核对 PNG 和输入参数                                                                                   |
| `CAPTCHA_RESPONSE`                                       | 模型返回结构异常，核对 `choices[0].message.content` 是否为字符串。REST 外层的 `result` 由本地脚本解包                                                       |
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
| `POST /sync`                                          | 无请求体。创建批次并投递发现任务，202 返回 `data.id`。已有运行中批次时返回 409 和 `error.id`                                            |
| `GET /sync/latest`、`GET /sync/:id`                   | 批次 ID、状态、课程总数、处理数、成功数、失败数、开始与结束时间、错误码                                                                 |
| `GET /sync/:id/errors`                                | 按记录顺序返回任务、课程、节点、资料来源和 ID、错误码及时间。无对应上下文的 ID 为 null                                                  |
| `GET /courses`                                        | 最新一次已取得课程列表的批次中，每门课的 `id`、`name`、`lastRunId`、`updatedAt`、`syncStatus`、`candidateCount`                         |
| `GET /courses/:id/materials`                          | 当前批次的候选资料。`kind` 为 `material`、`exam` 或 `work`，`id` 为对应列表行 ID。考试和作业返回纯文本 `content`，文件名和扩展名为 null |
| `GET /courses/:id/materials/:nodeId/:materialId/file` | 仅对当前批次已下载的 Word 附件返回原件流。使用私有缓存策略及附件下载响应头                                                              |

JSON 成功响应包含 `ok: true` 和 `data`，失败格式为 `{"ok":false,"error":{"code":"..."}}`。参数无效返回 400，资源不存在返回 404，方法不符返回 405，内部故障返回 500。时间使用 UTC。接口不返回 Cookie、token、加密会话、学校原始下载地址或 R2 Key。

批次状态为 `running`、`succeeded`、`partial` 或 `failed`。课程任务状态为 `queued`、`running`、`succeeded` 或 `failed`。课程列表发布后，候选数随本批次进度增加，包含 `downloaded` 和 `failed` 两类记录。课程列表获取失败时仍可查看上一次成功取得的列表。未出现在新列表中的旧课与旧附件不再通过当前接口提供。

SvelteKit 服务端可直接使用现有绑定。Service Binding URL 的主机名仅用于构造请求，浏览器不应直连此 Worker。将来向浏览器开放入口时，调用方需要先做用户鉴权。

```ts
const response = await platform.env.COURSE_SYNC.fetch("https://course-sync/sync", {
	method: "POST",
});
const result = await response.json();
```

## 任务、存储和故障处理

- D1 部分唯一索引限制同一时间只有一个运行中的批次。启动时若旧批次两小时没有进展，会将其标为 `SYNC_TIMEOUT` 并清除会话。这项检查由下一次启动触发。
- 登录与所有学校 API 共用 tough-cookie 会话。通过 SHA-256 将高熵 `SESSION_KEY` 转为 AES-256 密钥，再用 AES-GCM、随机 12 字节 IV 和批次 ID 附加认证数据加密 CookieJar 与 token。每次保存更新密文，结束时清空。队列消息只含任务 UUID 和进度版本。
- 同一节点分别检查 `tabFile`、`tabExam` 和 `tabWork`，只处理严格为 `true` 的入口。考试和作业从列表链接提取 `examId` 或 `workId`，只读取可开始（`flag=0`）和进行中（`flag=1`）的任务。仅在可开始且入口页显示有效的开始按钮时请求开始，结果不确定时不重发。不会答题、提交或访问题目正文中的链接。
- 考试和作业每项预留最多 4 次学校请求、2 次 D1 写入及 4 次分析投递和异常处理操作。开始前先保存游标标记，防止消息重投时重复开始。正文按 UTF-8 计算 SHA-256 和大小，直接进入分析，无需 Word 解析或 R2。
- 章节或资料接口明确返回 `status: false` 且提示“课程已结束”时，停止读取该课剩余节点，保留课程并按处理完成计数。没有附件节点的课程也正常完成。其他缺少列表或分页信息的异常仍记录为 `INVALID_RESPONSE`。
- 课程清单和课程任务在一次 D1 事务中写入，每次最多投递 100 门。主队列保持 `max_batch_size=1`、`max_concurrency=1`。续接先入队再提交新进度，依赖主队列串行消费，请勿独立提高并发。旧版本和已完成任务的重复消息会被忽略。
- 每次扫描按 28 次操作分配预算，额外预留登录、状态、排队和汇总开销。每个 Word 候选按最多 3 次 GET、2 次 R2 操作、1 次附件写入和 4 次分析投递及异常记录操作预留预算。大课程保存节点列表、当前节点、页码和页内偏移。页中续接会重读当前页，若学校在同步途中变更分页顺序，可能漏项或重复读取，可再次同步核对。参见 [Workers 限制](https://developers.cloudflare.com/workers/platform/limits/)、[D1 限制](https://developers.cloudflare.com/d1/platform/limits/)及 [Queues 限制](https://developers.cloudflare.com/queues/platform/limits/)。
- 仅访问 HTTPS 的 `s3.taiskeji.com`，逐跳校验最多两次重定向，不携带学校登录头。单文件限制 16 MiB，下载超时 30 秒。两处均无后缀或后缀冲突时记录 `FILE_TYPE_UNKNOWN` 并跳过。已明确为其他格式的文件直接略过。文件内容不做 Word 结构解析。
- 每批次重新下载。R2 路径为 `requirements/{courseId}/{nodeId}/{materialId}/{sha256}.{extension}`。同一附件内容未变时复用对象，有变化时写入新对象并更新 D1。旧版对象暂不自动清理。
- 候选资料成功写入 D1 后按 SHA-256 和分析版本申请任务，队列仅接收任务 UUID。同内容的资料共用结果。投递失败时游标保留待发哈希及资料标识，下次重试先补发，避免重复获取。重试耗尽会在同步错误列表记录 `ANALYSIS_QUEUE_SEND`，保留原件或正文并继续处理后续资料。可通过分析服务补发，下一次同步也会重新投递 `QUEUE_SEND` 任务。同步状态与分析状态独立。
- 会话失效时每个课程任务最多重新登录一次。网络和存储瞬时错误按消息有限退避重试，最多重试 3 次。附件重试用尽后记录失败并继续扫描。仍无法处理的消息由死信消费者结束任务并汇总。发现任务失败会终止批次。错误接口只提供本地定义的代码。
- 排查时优先检查 `CONFIGURATION`、`SESSION_KEY_INVALID`、`CREDENTIALS`、`CAPTCHA` 和 `CAPTCHA_MODEL`。若出现 `NETWORK`、`INVALID_RESPONSE`、`UNSAFE_DOWNLOAD_URL` 或 `FILE_TOO_LARGE`，分别检查网络、响应结构、允许的附件域名或文件体积。请勿记录完整登录响应、凭据或原始文件。

## 部署说明

以下远程命令仅在准备发布时手动执行。复用现有 D1、R2、主队列、死信队列、AI 与 Secrets，无需重新创建。确认死信队列由本 Worker 消费，且没有其他消费者冲突。可执行 `pnpm exec wrangler secret list` 核对 Secret 名称。仅在缺失或计划轮换时使用 `pnpm exec wrangler secret put <名称>` 交互录入，避免把值写入命令行。

```sh
pnpm exec wrangler d1 migrations apply auto-paper-db --remote
pnpm run deploy
```

发布前等待当前同步结束，确认共享 D1 已按顺序应用至 `0003_assessment_content.sql`，分析队列及其消费者已就绪。分析版本变更后同时更新两个 Worker。保持 `workers_dev: false`、`preview_urls: false`、R2 私有且不添加公网路由。课程同步沿用每周一 UTC 00:00 的定时任务。
