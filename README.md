# gzs-studio-plugin

New API 任务插件：把 **驱动工作室（GZS Studio）** 的图像任务接口翻译成标准 OpenAI 图像协议。

- 下游：`POST /v1/images/generations`、`POST /v1/images/edits`（OpenAI 标准，JSON 或 multipart）
- 上游：`POST /v1/studio/images` → `GET /v1/studio/tasks/{id}` → `GET /v1/studio/tasks/{id}/artifacts`
- 计费：按 `image_count` 计数

装上之后，任何按 OpenAI 图像协议说话的客户端（Cherry Studio、OpenWebUI、各类 SDK、你自己的业务代码）都能直接调你的 New API，看不到工作室的私有协议。

## 为什么需要它

驱动工作室的图生图不在标准路径上：

| 路径 | 谁在服务 | 认 `sk-` 密钥 |
| --- | --- | --- |
| `/v1/images/generations` | new-api | ✅ |
| `/v1/studio/images` | new-api（任务插件路由） | ✅ |
| `/v1/images/edits` | 工作室自己的后端 | ❌ 401 |

`/v1/images/edits` 被 nginx 分流到工作室后端，那套不实现 OpenAI 的 multipart 编辑协议。任务插件正是用来吸收这种差异的：宿主把标准请求交给插件，插件翻译成上游方言，宿主负责轮询、重试、产物代理和计费。

## 安装

### 方式一：从 URL 导入（推荐）

1. 用 **Root** 登录 New API，打开「任务插件」（`/task-plugins`），确认右上角总开关已开启。
2. 点「上传插件」→「从 URL 导入」，粘贴：

   ```
   https://raw.githubusercontent.com/lin-1259/gzs-studio-plugin/main/plugin.js
   ```

3. 检查源码后「安装并启用」，运行状态应为「已注册」。

### 方式二：本地上传

下载本仓库的 `plugin.js`，在「上传插件」里直接选文件。

## 建渠道

「渠道」→「创建渠道」→ 切到「插件」分类 → 选 **GZS Studio Image**：

| 字段 | 值 |
| --- | --- |
| 类型 | 任务插件（61，选插件后自动设） |
| API 地址 | `https://gzs.qudongapi.top` |
| API 密钥 | 你在工作室「个人 → API 密钥」创建的那把 `sk-...` |
| 模型 | `gpt-image-2.6`（可加 `codex-image:gpt-image-2.6`） |
| 分组 | 需要使用它的用户分组 |

然后给 `gpt-image-2.6` 配价：计费字段 `image_count`（按张计价）。

> API 地址填域名根，不要带 `/v1`。插件自己拼 `/v1/studio/images`。

## 调用

### 文生图

```bash
curl -sS https://你的网关/v1/images/generations \
  -H "Authorization: Bearer sk-你的网关密钥" \
  -H 'Content-Type: application/json' \
  -d '{"model":"gpt-image-2.6","prompt":"a cat by a window","n":1,"size":"1024x1024"}'
```

### 图生图（标准 multipart）

```bash
curl -sS https://你的网关/v1/images/edits \
  -H "Authorization: Bearer sk-你的网关密钥" \
  -F model=gpt-image-2.6 \
  -F prompt="把苹果换成橙子，保持构图和光线" \
  -F n=1 \
  -F size=1024x1024 \
  -F image=@apple.jpg
```

返回标准 OpenAI 结构：

```json
{"created":1795832150,"data":[{"url":"https://你的网关/.../content"}]}
```

客户端要 `b64_json` 时，宿主会按 `response_format` 处理；也可以显式传 `"response_format":"b64_json"`。

## 参数与限制

| 项 | 规则 |
| --- | --- |
| `n` | **必须是 1**。上游一个任务只出一张，要多张就多次提交 |
| `image` / `images` | 最多 16 张参考图；multipart 用 `image` 或 `image[]`，JSON 用 data URL |
| `size` | `1024x1024`、`1024x1536` 等精确像素，或 1K/2K/4K/8K 档位 |
| `output_format` | `png` / `jpeg` / `webp`，默认 `png` |
| 音频 / 视频参考 | 不支持（上游限制） |
| 单张耗时 | 约 20~30 秒 |

## 工作流程

1. 宿主收到标准图像请求，`protocols.openai_image.decodeRequest` 归一化成提交意图。
2. `buildSubmitRequest` 发 `POST /v1/studio/images`，`parseSubmitResponse` 取出 `task_id`。
3. 宿主轮询 `buildQueryRequest`：先查状态，看到 `SUCCESS` 再查一次 `/artifacts` 拿签名 `content_url`。
4. `render` 把产物地址渲染成标准 `data[].url`；`buildContentRequest` 让宿主代理下载（签名链接带令牌，不跟渠道密钥走）。
5. `extractUsage` 报告 `image_count`，宿主结算。

## 自测

```bash
node test.mjs          # 13 项钩子用例
new-api plugin lint plugin.js
new-api plugin test plugin.js --fixture golden.json
```

`test.mjs` 不需要宿主，直接跑钩子。

## 偶发失败：`Image AI upscaling failed; generated output was not accepted`

上游工作室在交付前会用 AI 超分把图拉到要求的精确像素，再复验尺寸。超分产物没通过复验时，任务被标成 FAILURE，**这一张不计费**。实测这是上游的偶发窗口，不是尺寸或参数问题：

| 场景 | 结果 |
| --- | --- |
| 直连工作室，6 张串行（3×1024×1024 + 3×1024×1536） | 6/6 成功，尺寸精确 |
| 经网关，4 张并发 | 4/4 成功 |
| 经网关，6 张并发（第一次） | **3/6 失败**，同一分钟内连续挂 |
| 经网关，6 张并发（第二次） | 6/6 成功 |
| 经网关，6 张并发度 2 | 6/6 成功 |

插件把这类失败的原因加上 `[upscale_rejected]` 前缀透传，客户端可以按这个码自动重试：

| 建议 | 值 |
| --- | --- |
| 重试次数 | 2 次 |
| 间隔 | 3~5 秒 |
| 重试范围 | 只重试失败的那一张，不要整批重发 |

`n` 只能是 1，所以「一次生成 4 张」在网关上就是 4 个独立任务，一张失败不影响其余三张——这是预期行为。

## 排错

| 现象 | 原因 |
| --- | --- |
| `Invalid API key` | API 密钥不是工作室「个人 → API 密钥」那页的，或者用了 new-api 面板里别的卡 |
| `this route requires a JSON body` | 请求打到了 `/v1/studio/images` 却用了 multipart；插件已按 JSON 发，若出现说明渠道 Base URL 被改成带路径了 |
| `n must be 1` | 客户端传了 `n > 1` |
| 任务一直 `IN_PROGRESS` | 上游卡住；插件按宿主超时清理，检查工作室侧任务状态 |
| 产物 403/404 | 签名链接过期，`buildContentRequest` 会重新取一次 |
| `[upscale_rejected] ...` | 上游超分校验未通过，不计费，重试同一张即可 |

## 许可

MIT
