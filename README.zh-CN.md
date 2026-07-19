# Codex Imagegen Batch

[English](README.md) | [简体中文](README.zh-CN.md)

用一句自然语言，让 Codex 批量生图。插件会轻量优化创意 Prompt，通过本机已登录的 Codex CLI 启动隔离的 `codex exec` 生图任务，校验每张 PNG，并返回绝对路径与 Markdown 预览。

用户不需要编写执行指令，也不需要自己写很长的生图 Prompt。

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

## Prompt 优化

skill 提取了 AI Media Canvas 生图 skill 中有价值的 Prompt 规则，但不会复制其画布工作流或 `generate_image` 执行链。

- 已经具体的 Prompt 只整理结构，不继续扩写。
- 模糊 Prompt 只补充真正有帮助的内容：主体与动作、风格、构图、场景或氛围、约束。
- 普通任务尽量保持一句话，目标不超过约 80 个英文单词或 160 个中日韩字符。
- 普通变体保持同一个核心 Prompt，除非用户明确要求不同构图、配色、角度或氛围。
- 参考图编辑会说明每张图的角色，并使用“只修改 X，保留 Y”的不变量约束。

示例：

```text
用户：生成 8 张小女孩跳舞的图片。
优化后的核心 Prompt：A cheerful little girl dancing, full-body, warm children's-book illustration, soft light, no text.
```

详细规则位于 skill 的 `references/prompting.md`，只在复杂编辑、多参考图角色、合成、身份一致性、透明背景、精确文字、专业资产类型或明确要求高级优化时读取。普通模糊需求直接使用主 skill 中的短规则，不会额外加载长 reference。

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
使用 $codex-imagegen-batch，以 /abs/scene.png 为场景、/abs/person.png 为人物，生成 4 张合成图。
```

脚本输入中的 `referenceImages` 兼容本地路径、HTTP(S) URL 和 `data:image/...;base64,...`。内置 `image_gen` 的 `referenced_image_paths` 接收本地文件路径，因此脚本会先把 URL 或 data URL 转成临时本地文件。每个任务最多 16 张参考图。

## 直接运行脚本

```bash
node plugins/codex-imagegen-batch/scripts/codex-imagegen-batch.mjs \
  --input prompts.jsonl \
  --output-dir ./output \
  --concurrency 2
```

JSONL 一行对应一张最终图片：

```json
{"id":"dancing-girl-01","prompt":"A cheerful little girl dancing, full-body, warm children's-book illustration, soft light, no text","aspectRatio":"1:1","quality":"standard"}
```

脚本默认使用 `gpt-5.5 + low`，禁用用户配置、rules 和 plugins，也不会加载内置 imagegen skill。脚本不设置最大并发数；`--concurrency` 接受任意正整数，实际并发不会超过任务总数。

已有 PNG 默认不会覆盖。使用 `--resume` 续跑中断任务，只有明确需要替换时才使用 `--overwrite`。

```bash
node plugins/codex-imagegen-batch/scripts/codex-imagegen-batch.mjs --help
```

## 输出

最终目录包含 PNG 和 `batch-report.json`。skill 会按以下格式返回：

```markdown
1. `/absolute/path/dancing-girl-01.png`

![dancing-girl-01](/absolute/path/dancing-girl-01.png)
```

一次真实 8 图测试使用 `gpt-5.5 + low`、`standard`、`1:1` 和 8 并发，总耗时 106.1 秒；8 张结果均为完整的 1254×1254 PNG。

## 许可证

仓库原创内容采用 [MIT](LICENSE)；从 AI Media Canvas imagegen skill 改编的 Prompt 规则采用 [Apache-2.0](LICENSES/Apache-2.0.txt)，详见 [NOTICE](NOTICE)。

> This repository was created with the assistance of OpenAI Codex.
