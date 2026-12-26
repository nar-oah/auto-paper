# 封面生成 Worker

`auto-paper-cover-generation` 仅供内部 Service Binding 调用。它将[固定模板](src/templates/cover.docx)随 Worker 打包，只替换课程、题目、学年和学期，保留模板的校徽、固定信息和排版。唯一的绑定 `FILES` 指向现有私有 R2 桶 `auto-paper-files`。

## 本地验证与发布

在仓库根目录运行以下命令。测试在 workerd 中生成 DOCX、比对模板并读回隔离的 R2 对象。

```sh
pnpm --dir workers/cover-generation run check
pnpm test:cover
pnpm build:cover
pnpm dev:cover
```

开发服务使用根目录的 `.cloudflare/registry/` 和 `.cloudflare/state/`。在另一个终端发送请求即可写入本地 R2，无需启动其他服务。

```sh
curl -fsS http://127.0.0.1:8792/covers \
  -H 'Content-Type: application/json' \
  --data '{"paperId":"demo-01","courseName":"国际金融","markdown":"# 国际资本流动与汇率\n\n正文"}'
```

确认目标账户后可用 `pnpm deploy:cover` 发布。保留 `workersDev: false`、`previewUrls: false` 和无公网路由的配置。后续调用方可在自己的 `cloudflare.config.ts` 中声明 `COVER_GENERATION: bindings.worker({ worker: "auto-paper-cover-generation" })`，然后通过 `env.COVER_GENERATION.fetch("https://cover-generation/covers", options)` 发送同样的 POST 请求。

## POST /covers

请求正文为 JSON。三个字段都必须是非空字符串。

- `paperId` 作为 R2 对象键中的单个路径段，不能是 `.` 或 `..`，也不能包含空白、控制字符、正斜杠或反斜杠。完整对象键最多 1024 个 UTF-8 字节。
- `courseName` 填入 `{{course_name}}`。
- `markdown` 取第一个顶层一级标题的文本。支持 `# 标题` 和等号下划线标题，忽略围栏代码块、缩进代码和其他级别的标题。

题目每行按 15 个全角字符估算，英文字母和数字各占半个全角字符。单行题目填入 `{{paper_title_line1}}`，`{{paper_title_line2}}` 传空字符串，模板会移除第二行。较长的题目尽量均衡分为两行，优先避开英文单词内部和不合适的标点位置。两行放不下时返回错误，不截断题目，也不写入 R2。

按北京时间（`Asia/Shanghai`）计算 `{{academic_year}}` 和 `{{semester}}`。9 至 12 月为当年起始的第 1 学期，次年 1 月仍属第 1 学期，2 至 8 月为同一学年的第 2 学期。例如 2026 年 2 月填入 `2025-2026` 和 `2`。

文件写入 `papers/{paperId}/cover.docx` 后返回 HTTP 200。同一 ID 再次生成会覆盖原封面。

```json
{ "ok": true, "data": { "key": "papers/demo-01/cover.docx" } }
```

失败时返回 `{ "ok": false, "error": { "code": "..." } }`。

| HTTP | 错误码                   | 含义                                 |
| ---- | ------------------------ | ------------------------------------ |
| 400  | `INVALID_PARAMETER`      | 请求 JSON、字段或对象键无效          |
| 400  | `MISSING_PAPER_TITLE`    | 缺少一级标题或标题为空               |
| 400  | `PAPER_TITLE_TOO_LONG`   | 题目超出封面双行容量                 |
| 404  | `NOT_FOUND`              | 路径不存在                           |
| 405  | `METHOD_NOT_ALLOWED`     | 请求方法错误，响应包含 `Allow: POST` |
| 500  | `TEMPLATE_RENDER_FAILED` | 无法填充或生成 DOCX                  |
| 503  | `R2_WRITE`               | R2 写入失败                          |
