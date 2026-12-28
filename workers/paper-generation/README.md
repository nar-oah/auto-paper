# 论文生成 Worker

`auto-paper-paper-generation` 通过 Web 的 `PAPER_GENERATION` Service Binding 接收请求，使用已有 D1 `auto-paper-db`、私有 R2 `auto-paper-files` 和 `BROWSER` Browser Run 绑定。关闭 workers.dev 和 Preview URLs。无公网资源路由，无新增表、队列或部署单元。

## 接口和版本

| 请求                         | 结果                                                                                |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `POST /courses/:id/generate` | 生成或重新生成当前版本，成功返回 `{"ok":true,"data":{"courseId":11,"version":"…"}}` |
| `GET /courses/:id/pdf`       | 流式下载 `paper-{id}.pdf`，返回 `application/pdf`、`private, no-store`              |

课程页为两个请求携带 `X-Confirm-Paper`，取值为 [论文管理](../paper-management/README.md) 返回的当前版本。只处理手动课程和各平台当前目录中的论文。上传和打印都使用 [paper-source](../../packages/paper-source/markdown.ts)，按要求包内的 AGENTS.md 校验。课程名称取自 D1，封面和正文标题取自同一个 H1。学年按上海时间 9 月开始，2 月至 8 月为第二学期。

所有生成请求通过 D1 原子登记正在生成的版本，生成结束后释放，意外中断时 10 分钟后可重试。批量请求附带 `X-Paper-Batch: 1`，会核对提交状态并跳过已提交课程。批量生成还会检查 R2，避免覆盖已有 PDF。单门课仍可手动重新生成。

通过 D1 核对版本后，只访问该版本目录内的 Markdown 和已登记配图。打印前后及下载读取后核对版本，产物保存到 `papers/{courseId}/{version}/paper.pdf`。同版本重新生成失败时保留原 PDF。上传替换或删除会清理旧产物。列表根据当前版本的 R2 HEAD 返回 `paper.pdfReady`，刷新和下载都不启动浏览器。

错误响应为 `{"ok":false,"error":{"code":"…","message":"…"}}`。缺少源文件或当前版本 PDF 返回 404，版本冲突返回 409，旧版源文件不符合规范、图片解码失败或标题超过两行返回 422。标题按加载字体后的实际宽度分行，超长时须修改原文。浏览器限流返回 429，字体、浏览器或存储服务异常会给出中文提示。

## 字体与本地验证

准备有使用权限的原文件，放在仓库外目录，或放在 Git 已忽略的 `.cloudflare/fonts/`。不要提交字体、在 CSS 中引用系统字体文件、开放 R2 或使用外部字体站。生产与本地 R2 都通过 `FILES` 读取以下固定键。

| 对象键              | CSS 字体        | 字重                     |
| ------------------- | --------------- | ------------------------ |
| `fonts/simsun.ttc`  | SimSun 宋体     | 400，中文标题按 CSS 加粗 |
| `fonts/simhei.ttf`  | SimHei 黑体     | 400                      |
| `fonts/times.ttf`   | Times New Roman | 400                      |
| `fonts/timesbd.ttf` | Times New Roman | 700                      |

以下命令在仓库根目录执行。`CHROMIUM_PATH` 指向本机 Chromium、Chrome 或 chrome-headless-shell 的可执行文件。验证脚本从本地目录拦截提供资源，不访问 R2 和 Cloudflare 账户。

```sh
export FONT_DIR="$PWD/.cloudflare/fonts"
export CHROMIUM_PATH="/absolute/path/to/chromium"
pnpm check:generation
pnpm test:generation
pnpm build:generation
pnpm verify:pdf
```

`pnpm verify:pdf` 使用与线上相同的 HTML、CSS、标题测量、字体检查及打印代码。输出 `.cloudflare/pdf-check/paper-1.pdf` 和 `paper-2.pdf` 分别用于对照单行与双行封面。PDF.js 逐页检查 A4、封面无页码、正文居中页码从 1 开始、图与图题同页、长表跨页重复表头。另测混合宽度标题、超长标题、缺失/错放字体和损坏图片。CI 没有私有字体，仅运行 Chromium 缺字拒绝用例和完整 workerd 单测。

本地全链路联调需把字体放入共享的本地 R2。下列命令仅写本地模拟存储。

```sh
for name in simsun.ttc simhei.ttf times.ttf timesbd.ttf; do
  pnpm exec cf r2 objects put "fonts/$name" --bucket-name auto-paper-files \
    --file "$FONT_DIR/$name" --local --persist-to .cloudflare/state
done
pnpm db:migrate:local
pnpm dev:generation
```

服务监听 `127.0.0.1:8792`。按[根目录联调说明](../../README.md#本地联调)启动其他服务，上传符合规范的源文件，在课程页生成和下载。首次使用本地 Browser Binding 时 cf 可能安装 Chromium。Miniflare 暂无云端的出站路由 RPC，开发构建通过 Puppeteer 逐个拦截请求，由同一私有资源入口提供响应。

### TTC 兼容性

CSS 不指定格式提示，让 Chromium 识别字体内容。先等待四个 FontFace 加载、所有图片解码，再用 CDP 的 `CSS.getPlatformFontsForNode` 按论文中实际出现的字符检查字形提供者、PostScript 名及自定义字体标记。缺字库、错误字重文件、错误集合成员或宿主机替代字体都会中止打印。本机 Chromium 159 实测可直接加载原始 SimSun TTC。

若目标 Chromium 拒绝该 TTC，先核对集合中 SimSun 的序号。仅在许可允许时用本地 FontTools 提取单个字面，下例假设 SimSun 是第 0 个。不要覆盖原字体。保留 R2 的既定对象键，单独把提取结果以 `font/ttf` 写入本地键并复测。

```sh
mkdir -p .cloudflare/font-check
uvx --from fonttools fonttools ttLib -y 0 -o .cloudflare/font-check/simsun.ttf "$FONT_DIR/simsun.ttc"
pnpm exec cf r2 objects put fonts/simsun.ttc --bucket-name auto-paper-files \
  --file .cloudflare/font-check/simsun.ttf --content-type font/ttf \
  --local --persist-to .cloudflare/state
```

## 安全和免费套餐验证

生产构建使用 [Browser Run 出站路由](https://developers.cloudflare.com/browser-run/features/outbound-workers/) 将 `http://paper.internal` 转到同一脚本的 `ctx.exports.PaperResources`。入口只接受四个字体键和本次论文的图片序号。字体由 R2 流式传给浏览器，HTML 只内嵌固定校徽。动态文本均转义，CSP 限制资源来源，[会话网络策略](https://developers.cloudflare.com/browser-run/features/guardrails/) 通过空域名列表禁止其余 HTTP 和 HTTPS 请求。

- [Workers Free 限制](https://developers.cloudflare.com/workers/platform/limits/) 为每个 HTTP 请求 10 ms CPU、每个 isolate 128 MB 内存。等待网络或浏览器的时间不等于 Worker CPU。生成路径会解析 Markdown、处理 CDP 消息并在写入 R2 前持有 PDF 字节。大表格、高分辨率配图和并发请求都可能超限。
- [Browser Run Free 限制](https://developers.cloudflare.com/browser-run/limits/) 为每个账户每天 10 分钟、最多 3 个并发浏览器、每 20 秒新建 1 个实例。每次生成只启动一个会话、打印一次，并在 finally 中关闭。遇到 429 时先检查启动频率、并发及当天剩余额度，不自动重试。
- 本地验证在样稿旁写出 JSON，记录当前 Node 线程解析及 HTML 生成的 CPU 时间、前后堆用量差、打印耗时、HTML 与 PDF 大小。堆差会受垃圾回收影响，不能当作峰值。开发时的资源拦截和云端流式路由也有差异。
- 云端验收时用普通论文和接近上传上限的样本各生成一次，间隔至少 20 秒。对照 Workers Metrics 的 CPU 分位数、CPU 超限及内存超限错误，检查 Browser Run 的会话时长、关闭原因和当日总用量。再只下载 PDF，确认不会新增会话。离线测试无法证明云端不会超限。
