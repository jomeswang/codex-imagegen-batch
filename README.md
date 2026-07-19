# Codex Imagegen Batch

用一句自然语言，让 Codex 批量生图并返回每张 PNG 的绝对路径和 Markdown 预览。插件内部通过本机已登录的 `codex exec` 调用内置 `image_gen`；用户不需要编写长执行 Prompt。

## 安装

环境要求：Node.js 20+、已安装并登录 Codex CLI，且 `image_generation` 与 `fast_mode` 可用。

```bash
codex plugin marketplace add jomeswang/codex-imagegen-batch
codex plugin add codex-imagegen-batch@jomeswang-image-tools
```

安装后请新建一个 Codex 任务，使 skill 被重新发现。

## 一句话使用

```text
使用 $codex-imagegen-batch 帮我生成 8 张小女孩跳舞的图片，并输出绝对路径和 Markdown 预览。
```

也可以不显式写 skill 名：

```text
帮我批量生成 8 张小女孩跳舞的图片，并输出绝对路径和 Markdown 预览。
```

## 文生图与参考图

文生图：

```text
使用 $codex-imagegen-batch 生成 6 张 16:9 的极简网站背景图。
```

单参考图：

```text
使用 $codex-imagegen-batch，基于 /absolute/reference.png 生成 4 个变体，保留人物身份与构图。
```

多参考图：

```text
使用 $codex-imagegen-batch，以第一张图为场景、第二张图为人物，生成 4 张合成图：/abs/scene.png /abs/person.png。
```

脚本输入中的 `referenceImages` 兼容本地路径、HTTP(S) URL 和 `data:image/...;base64,...`。`image_gen` 的 `referenced_image_paths` 本身接收文件路径；脚本会先把 URL 或 base64 data URL 转成临时本地文件，再传给工具。每个任务最多 16 张参考图。

## 直接运行脚本

```bash
node plugins/codex-imagegen-batch/scripts/codex-imagegen-batch.mjs \
  --input prompts.jsonl \
  --output-dir ./output \
  --concurrency 2
```

JSONL 一行对应一张最终图片：

```json
{"id":"dancing-girl-01","prompt":"A happy little girl dancing, children's-book illustration, no text","aspectRatio":"1:1","quality":"standard"}
```

脚本默认使用 `gpt-5.5 + low`，禁用用户配置、rules 和 plugins，不读取 imagegen skill。它不设置最大并发数；`--concurrency` 接受任意正整数，实际并发不会超过任务数。已有图片默认不会覆盖，使用 `--resume` 续跑，只有明确需要替换时才使用 `--overwrite`。

查看所有参数：

```bash
node plugins/codex-imagegen-batch/scripts/codex-imagegen-batch.mjs --help
```

## 输出

最终目录包含 PNG 和 `batch-report.json`。skill 会按以下格式返回：

```markdown
1. `/absolute/path/dancing-girl-01.png`

![dancing-girl-01](/absolute/path/dancing-girl-01.png)
```

## License

[MIT](LICENSE)

> This repository was created with the assistance of OpenAI Codex.
