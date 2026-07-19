---
name: codex-imagegen-batch
description: Batch-generate raster images through the signed-in local Codex CLI and return validated PNG absolute paths plus Markdown previews. Use when a user asks for multiple generated images or variants, bulk image generation, text-to-image batches, or image-to-image batches with one or more local, HTTP(S), or base64 data-URL reference images. Also use when the user names codex-imagegen-batch or asks for a short one-sentence way to generate many images.
---

# Codex Imagegen Batch

Turn a short request into optimized, deterministic batch input. Keep the user's creative prompt concise; do not require the user to write execution instructions.

## Optimize prompts

Preserve the user's intent and wording first. For an ordinary vague request, add only the missing details that materially improve generation: subject/action, style or medium, useful framing, scene or mood, and must-avoid constraints. Target one compact sentence or at most about 80 English words / 160 CJK characters. Never add unrelated characters, props, branding, slogans, story beats, or arbitrary placement.

For an already detailed prompt, normalize it without expansion. For repeated variants, keep one optimized core prompt stable; vary one or two named attributes only when the user explicitly asks for diversity. For edits and reference-image work, label every input role and state invariants as `change only X; preserve Y`.

Use the rules above directly for ordinary prompts, including simple vague requests such as `a little girl dancing`; do not read a reference for those. Read [references/prompting.md](references/prompting.md) only when the request includes exact in-image text, multiple reference roles, an edit with invariants, compositing, identity/character consistency, transparency, specialized asset types, or explicitly asks for advanced prompt optimization.

## Run the batch

1. Resolve `../../scripts/codex-imagegen-batch.mjs` relative to this `SKILL.md` as the runner.
2. Extract the requested image count, subject, aspect ratio, quality, output location, concurrency, and references. Optimize the creative prompt using the rules above before writing tasks. Use `1:1`, `standard`, and concurrency `2` when unspecified. Do not impose a hard concurrency cap when the user specifies a positive value.
3. Create a project-bound output directory such as `output/imagegen/<short-slug>`. Never use a temporary directory for final images.
4. Write one JSONL row per final image. Use unique safe IDs. For ordinary variants, reuse the optimized core prompt unchanged and rely on generation randomness. Add a short distinguishing variation only when the user asks for varied results. Do not expand a short creative prompt into a long art brief.
5. Pass references in `referenceImages`, in semantic order. Accept local paths, HTTP(S) URLs, and `data:image/...;base64,...` values. Use at most 16 references per task. The runner materializes URL/data-URL inputs and sends local paths as `referenced_image_paths`.
6. Run `node <runner> --input <absolute-jsonl> --output-dir <absolute-output-dir> --concurrency <n>`. Run `--dry-run` first when input or references are nontrivial. Do not call the built-in image tool separately; the runner owns that call.
7. If a partial batch fails, rerun the same command with `--resume`; do not overwrite successful PNGs. Use `--overwrite` only when the user explicitly requests replacement.
8. Read `batch-report.json` and verify every requested task succeeded before claiming completion.

Each JSONL row has this shape:

```json
{"id":"dancing-girl-01","prompt":"A cheerful little girl dancing, full-body, warm children's-book illustration, soft light, no text","aspectRatio":"1:1","quality":"standard","referenceImages":[]}
```

## Return results

Return every successful file twice: first its absolute path in backticks, then a local Markdown image using that same absolute path. Keep failures separate and identify their task IDs.

```markdown
1. `/absolute/path/dancing-girl-01.png`

![dancing-girl-01](/absolute/path/dancing-girl-01.png)
```

For a one-line invocation, accept prompts such as: `Use $codex-imagegen-batch to generate 8 images of a little girl dancing and show Markdown previews.`
