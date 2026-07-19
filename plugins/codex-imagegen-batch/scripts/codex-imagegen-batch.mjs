#!/usr/bin/env node

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  access,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  resolve,
} from "node:path";

const DEFAULT_MODEL = "gpt-5.5";
const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const MAX_REFERENCE_IMAGES = 16;
const POLL_MS = 100;
const activeChildren = new Set();

const options = parseArgs(process.argv.slice(2));

if (options.help) {
  printHelp();
} else {
  void main().catch((error) => {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exitCode = 1;
  });
}

process.on("SIGINT", () => {
  for (const child of activeChildren) child.kill("SIGTERM");
  process.exitCode = 130;
});

async function main() {
  const tasks = await loadTasks(options.input, options);
  await validateOutputPolicy(tasks, options);
  printEvent("batch.plan", {
    concurrency: options.concurrency,
    dryRun: options.dryRun,
    model: options.model,
    outputDir: options.outputDir,
    overwrite: options.overwrite,
    resume: options.resume,
    taskCount: tasks.length,
  });

  if (options.dryRun) {
    for (const task of tasks) {
      printEvent("task.plan", {
        aspectRatio: task.aspectRatio,
        id: task.id,
        outputPath: task.outputPath,
        promptLength: task.prompt.length,
        quality: task.quality,
        referenceImageCount: task.referenceImages.length,
      });
    }
    return;
  }

  await assertCodexReady(options);
  await mkdir(options.outputDir, { recursive: true });
  const startedAt = Date.now();
  const results = await mapWithConcurrency(
    tasks,
    options.concurrency,
    async (task) => runTask(task, options),
  );
  const succeeded = results.filter((result) => result.status === "succeeded");
  const failed = results.filter((result) => result.status === "failed");
  const skipped = results.filter((result) => result.status === "skipped");
  const report = {
    generatedAt: new Date().toISOString(),
    input: options.input,
    model: options.model,
    outputDir: options.outputDir,
    summary: {
      elapsedMs: Date.now() - startedAt,
      failed: failed.length,
      skipped: skipped.length,
      succeeded: succeeded.length,
      total: results.length,
    },
    results,
  };
  const reportPath = join(options.outputDir, "batch-report.json");
  await writeJsonAtomic(reportPath, report);
  printEvent("batch.done", { ...report.summary, reportPath });
  if (failed.length > 0) process.exitCode = 1;
}

async function runTask(task, runOptions) {
  if (runOptions.resume && (await fileExists(task.outputPath))) {
    const result = {
      id: task.id,
      outputPath: task.outputPath,
      status: "skipped",
    };
    printEvent("task.skipped", result);
    return result;
  }

  const startedAt = Date.now();
  printEvent("task.started", {
    id: task.id,
    promptLength: task.prompt.length,
    referenceImageCount: task.referenceImages.length,
  });
  try {
    const image = await generateImage(task, runOptions);
    const result = {
      elapsedMs: Date.now() - startedAt,
      height: image.height,
      id: task.id,
      outputPath: task.outputPath,
      outputSizeBytes: image.buffer.length,
      status: "succeeded",
      width: image.width,
    };
    printEvent("task.done", result);
    return result;
  } catch (error) {
    const result = {
      elapsedMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
      id: task.id,
      status: "failed",
    };
    printEvent("task.failed", result);
    return result;
  }
}

async function generateImage(task, runOptions) {
  const runDir = await mkdtemp(join(tmpdir(), "codex-imagegen-batch-"));
  const runHome = join(runDir, ".codex-home");
  const persistentCache = join(
    runOptions.codexHome,
    "cache",
    "codex-imagegen-batch",
    "models_cache.json",
  );

  try {
    await materializeCodexHome(runOptions.codexHome, runHome, persistentCache);
    const referenceImages = await materializeReferences(
      task.referenceImages,
      runDir,
    );
    const instruction = buildInstruction(task, referenceImages);
    const imagePath = await execCodex({
      codexPath: runOptions.codexPath,
      env: { ...process.env, CODEX_HOME: runHome },
      generatedImagesDir: join(runHome, "generated_images"),
      instruction,
      model: runOptions.model,
      runDir,
      timeoutMs: runOptions.timeoutMs,
    });
    const buffer = await readFile(imagePath);
    const dimensions = parsePngDimensions(buffer);
    if (!dimensions || !isCompletePngBuffer(buffer)) {
      throw new Error("Codex produced an incomplete or invalid PNG.");
    }
    await writeFile(task.outputPath, buffer, {
      flag: runOptions.overwrite ? "w" : "wx",
    });
    return { buffer, ...dimensions };
  } finally {
    await persistModelsCache(
      join(runHome, "models_cache.json"),
      persistentCache,
    ).catch(() => {});
    await rm(runDir, { recursive: true, force: true });
  }
}

function buildInstruction(task, referenceImages) {
  const imagePrompt = [
    task.prompt,
    `Aspect ratio: ${task.aspectRatio}.`,
    ...(task.size ? [`Requested size: ${task.size}.`] : []),
    `Requested quality: ${task.quality}.`,
    "Output format: PNG.",
    ...(referenceImages.length > 0
      ? [
          "Use the supplied reference images in their listed order according to the prompt.",
        ]
      : []),
  ].join("\n");
  const toolArguments = {
    prompt: imagePrompt,
    ...(referenceImages.length > 0
      ? { referenced_image_paths: referenceImages }
      : {}),
  };
  return [
    "Call the built-in image_gen tool immediately and exactly once.",
    "Use exactly the JSON arguments below. Do not add, remove, rename, or rewrite any argument:",
    JSON.stringify(toolArguments),
    "Do not inspect files, read skills, use shell commands, call other tools, or explain the task.",
    "After the image tool returns, reply exactly DONE.",
  ].join("\n");
}

async function execCodex(input) {
  const child = spawn(
    input.codexPath,
    [
      "exec",
      "--ignore-user-config",
      "--ignore-rules",
      "--ephemeral",
      "--disable",
      "plugins",
      "--enable",
      "image_generation",
      "--enable",
      "fast_mode",
      "--json",
      "--color",
      "never",
      "-c",
      'model_reasoning_effort="low"',
      "-m",
      input.model,
      "--sandbox",
      "workspace-write",
      "--skip-git-repo-check",
      "-C",
      input.runDir,
      "--",
      input.instruction,
    ],
    {
      cwd: input.runDir,
      env: input.env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  activeChildren.add(child);
  let stdout = "";
  let stderr = "";
  let spawnError;
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout = appendTail(stdout, chunk);
  });
  child.stderr.on("data", (chunk) => {
    stderr = appendTail(stderr, chunk);
  });
  child.on("error", (error) => {
    spawnError = error;
  });

  try {
    const imagePath = await waitForStablePng({
      child,
      generatedImagesDir: input.generatedImagesDir,
      getOutput: () => ({ spawnError, stderr, stdout }),
      timeoutMs: input.timeoutMs,
    });
    await terminateChild(child);
    return imagePath;
  } catch (error) {
    await terminateChild(child);
    throw error;
  } finally {
    activeChildren.delete(child);
  }
}

async function waitForStablePng(input) {
  const startedAt = Date.now();
  let previousPath;
  let previousSize = -1;
  let stablePolls = 0;
  for (;;) {
    const candidates = await findPngs(input.generatedImagesDir);
    const candidate = candidates.at(-1);
    if (candidate) {
      if (candidate.path === previousPath && candidate.size === previousSize) {
        stablePolls += 1;
      } else {
        previousPath = candidate.path;
        previousSize = candidate.size;
        stablePolls = 0;
      }
      if (
        (stablePolls >= 2 || hasChildClosed(input.child)) &&
        (await isCompletePngFile(candidate.path))
      ) {
        return candidate.path;
      }
    }

    const output = input.getOutput();
    if (output.spawnError) throw output.spawnError;
    if (hasChildClosed(input.child)) {
      throw new Error(
        `Codex exited before producing a PNG: ${tail(output.stderr || output.stdout)}`,
      );
    }
    if (Date.now() - startedAt >= input.timeoutMs) {
      throw new Error(
        `Timed out after ${input.timeoutMs}ms: ${tail(output.stderr || output.stdout)}`,
      );
    }
    await delay(POLL_MS);
  }
}

async function findPngs(root) {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (isMissingFileError(error)) return [];
    throw error;
  }
  const images = [];
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) images.push(...(await findPngs(path)));
    else if (entry.isFile() && entry.name.toLowerCase().endsWith(".png")) {
      const metadata = await stat(path);
      images.push({ modifiedAt: metadata.mtimeMs, path, size: metadata.size });
    }
  }
  return images.sort(
    (left, right) =>
      left.modifiedAt - right.modifiedAt || left.path.localeCompare(right.path),
  );
}

async function materializeCodexHome(sourceHome, runHome, persistentCache) {
  await mkdir(runHome, { recursive: true });
  await copyIfPresent(join(sourceHome, "auth.json"), join(runHome, "auth.json"));
  await copyValidJsonIfPresent(
    persistentCache,
    join(runHome, "models_cache.json"),
  );
}

async function materializeReferences(referenceImages, runDir) {
  if (referenceImages.length === 0) return [];
  const referenceDir = join(runDir, "reference-images");
  await mkdir(referenceDir, { recursive: true });
  const paths = [];
  for (const [index, source] of referenceImages.entries()) {
    const targetBase = join(referenceDir, `reference-${index + 1}`);
    if (source.startsWith("data:")) {
      const parsed = parseDataUrl(source);
      const target = `${targetBase}.${extensionForMimeType(parsed.mimeType)}`;
      await writeFile(target, parsed.buffer);
      paths.push(target);
    } else if (/^https?:\/\//i.test(source)) {
      const response = await fetch(source);
      if (!response.ok) {
        throw new Error(`Unable to fetch reference ${index + 1}: ${response.status}`);
      }
      const mimeType =
        response.headers.get("content-type")?.split(";")[0]?.trim() ??
        "image/png";
      const target = `${targetBase}.${extensionForMimeType(mimeType)}`;
      await writeFile(target, Buffer.from(await response.arrayBuffer()));
      paths.push(target);
    } else {
      const extension = extname(source) || ".png";
      const target = `${targetBase}${extension}`;
      await copyFile(source, target);
      paths.push(target);
    }
  }
  return paths;
}

async function loadTasks(inputPath, runOptions) {
  const contents = await readFile(inputPath, "utf8");
  const inputDir = dirname(inputPath);
  const records = parseInputRecords(contents);
  if (records.length === 0) throw new Error("Input contains no tasks.");
  const ids = new Set();
  const filenames = new Set();
  const tasks = [];
  for (const [index, record] of records.entries()) {
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      throw new Error(`Task ${index + 1} must be a JSON object.`);
    }
    const id = requiredString(record.id, `Task ${index + 1} id`);
    const prompt = requiredString(record.prompt, `Task ${index + 1} prompt`);
    const filename = `${safeFilename(id)}.png`;
    if (ids.has(id)) throw new Error(`Duplicate task id: ${id}`);
    if (filenames.has(filename)) {
      throw new Error(`Task ids produce the same filename: ${filename}`);
    }
    ids.add(id);
    filenames.add(filename);
    const quality = optionalString(record.quality) ?? runOptions.defaultQuality;
    if (!new Set(["standard", "hd", "ultra"]).has(quality)) {
      throw new Error(`Task ${id} has unsupported quality: ${quality}`);
    }
    const aspectRatio =
      optionalString(record.aspectRatio) ?? runOptions.defaultAspectRatio;
    if (!/^\d+:\d+$/.test(aspectRatio)) {
      throw new Error(`Task ${id} has invalid aspectRatio: ${aspectRatio}`);
    }
    const size = optionalString(record.size);
    if (size && !/^\d+x\d+$/.test(size)) {
      throw new Error(`Task ${id} has invalid size: ${size}`);
    }
    const rawReferences = record.referenceImages ?? [];
    if (!Array.isArray(rawReferences)) {
      throw new Error(`Task ${id} referenceImages must be an array.`);
    }
    if (rawReferences.length > MAX_REFERENCE_IMAGES) {
      throw new Error(
        `Task ${id} has more than ${MAX_REFERENCE_IMAGES} reference images.`,
      );
    }
    const referenceImages = rawReferences.map((value, referenceIndex) => {
      const source = requiredString(
        value,
        `Task ${id} referenceImages[${referenceIndex}]`,
      );
      if (source.startsWith("data:") || /^https?:\/\//i.test(source)) {
        return source;
      }
      return isAbsolute(source) ? resolve(source) : resolve(inputDir, source);
    });
    for (const source of referenceImages) {
      if (!source.startsWith("data:") && !/^https?:\/\//i.test(source)) {
        await access(source);
      }
    }
    tasks.push({
      aspectRatio,
      id,
      outputPath: join(runOptions.outputDir, filename),
      prompt,
      quality,
      referenceImages,
      ...(size ? { size } : {}),
    });
  }
  return tasks;
}

function parseInputRecords(contents) {
  const trimmed = contents.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) throw new Error("JSON input must be an array.");
    return parsed;
  }
  return trimmed
    .split(/\r?\n/)
    .map((line, index) => ({ line: line.trim(), lineNumber: index + 1 }))
    .filter(({ line }) => line && !line.startsWith("#"))
    .map(({ line, lineNumber }) => {
      try {
        return JSON.parse(line);
      } catch (error) {
        throw new Error(
          `Invalid JSON on line ${lineNumber}: ${error instanceof Error ? error.message : error}`,
        );
      }
    });
}

async function validateOutputPolicy(tasks, runOptions) {
  if (runOptions.resume || runOptions.overwrite) return;
  const existing = [];
  for (const task of tasks) {
    if (await fileExists(task.outputPath)) existing.push(task.outputPath);
  }
  if (existing.length > 0) {
    throw new Error(
      `Output files already exist. Use --resume to skip them or --overwrite to replace them:\n${existing.join("\n")}`,
    );
  }
}

async function assertCodexReady(runOptions) {
  if (!(await fileExists(join(runOptions.codexHome, "auth.json"))) && !process.env.OPENAI_API_KEY) {
    throw new Error(
      `Codex auth was not found at ${join(runOptions.codexHome, "auth.json")}. Run codex login first.`,
    );
  }
  const version = await runCommand(runOptions.codexPath, ["--version"], 5_000, {
    ...process.env,
    CODEX_HOME: runOptions.codexHome,
  });
  const features = await runCommand(
    runOptions.codexPath,
    ["features", "list"],
    5_000,
    { ...process.env, CODEX_HOME: runOptions.codexHome },
  );
  for (const feature of ["image_generation", "fast_mode"]) {
    if (!features.split(/\r?\n/).some((line) => line.trim().startsWith(`${feature} `))) {
      throw new Error(`Codex feature is unavailable: ${feature}`);
    }
  }
  printEvent("codex.ready", { version: version.trim() });
}

function runCommand(command, args, timeoutMs, env) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`${command} ${args.join(" ")} timed out.`));
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timeout);
      if (code === 0) resolvePromise(stdout || stderr);
      else reject(new Error(`${command} exited ${code}: ${stderr || stdout}`));
    });
  });
}

function parseArgs(args) {
  const values = new Map();
  const booleans = new Set();
  const booleanFlags = new Set([
    "dry-run",
    "help",
    "overwrite",
    "resume",
  ]);
  const valueFlags = new Set([
    "codex-home",
    "codex-path",
    "concurrency",
    "default-aspect-ratio",
    "default-quality",
    "input",
    "model",
    "output-dir",
    "timeout-ms",
  ]);
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--") continue;
    if (!arg?.startsWith("--")) throw new Error(`Unexpected argument: ${arg}`);
    const name = arg.slice(2);
    if (booleanFlags.has(name)) {
      booleans.add(name);
      continue;
    }
    if (!valueFlags.has(name)) throw new Error(`Unknown option: ${arg}`);
    const value = args[index + 1];
    if (!value || value.startsWith("--")) {
      throw new Error(`Missing value for ${arg}`);
    }
    values.set(name, value);
    index += 1;
  }
  const help = booleans.has("help");
  const inputValue = values.get("input");
  if (!help && !inputValue) throw new Error("--input is required.");
  if (booleans.has("resume") && booleans.has("overwrite")) {
    throw new Error("--resume and --overwrite cannot be used together.");
  }
  const input = resolve(inputValue ?? "prompts.jsonl");
  const inputBase = basename(input, extname(input));
  const concurrency = positiveInteger(
    values.get("concurrency") ?? "2",
    "concurrency",
  );
  const defaultQuality = values.get("default-quality") ?? "standard";
  if (!new Set(["standard", "hd", "ultra"]).has(defaultQuality)) {
    throw new Error(`Unsupported --default-quality: ${defaultQuality}`);
  }
  const defaultAspectRatio = values.get("default-aspect-ratio") ?? "1:1";
  if (!/^\d+:\d+$/.test(defaultAspectRatio)) {
    throw new Error(`Invalid --default-aspect-ratio: ${defaultAspectRatio}`);
  }
  return {
    codexHome: resolve(values.get("codex-home") ?? join(homedir(), ".codex")),
    codexPath: values.get("codex-path") ?? "codex",
    concurrency,
    defaultAspectRatio,
    defaultQuality,
    dryRun: booleans.has("dry-run"),
    help,
    input,
    model: values.get("model") ?? DEFAULT_MODEL,
    outputDir: resolve(
      values.get("output-dir") ?? join("output", "imagegen", inputBase),
    ),
    overwrite: booleans.has("overwrite"),
    resume: booleans.has("resume"),
    timeoutMs: positiveInteger(
      values.get("timeout-ms") ?? String(DEFAULT_TIMEOUT_MS),
      "timeout-ms",
    ),
  };
}

function printHelp() {
  console.log(`Batch image generation through Codex exec

Usage:
  node codex-imagegen-batch.mjs --input prompts.jsonl [options]

Required:
  --input <path>                 JSONL file or JSON array of tasks

Options:
  --output-dir <path>            Default: output/imagegen/<input-name>
  --concurrency <positive integer>  Default: 2; no hard maximum
  --model <name>                 Default: ${DEFAULT_MODEL}
  --default-quality <value>      standard | hd | ultra; default: standard
  --default-aspect-ratio <ratio> Default: 1:1
  --timeout-ms <number>          Per-image timeout; default: ${DEFAULT_TIMEOUT_MS}
  --codex-path <path>            Default: codex
  --codex-home <path>            Default: ~/.codex
  --resume                       Skip existing output images
  --overwrite                    Explicitly replace existing output images
  --dry-run                      Validate and print the plan without Codex calls
  --help                          Show this help
`);
}

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      for (;;) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= items.length) return;
        results[index] = await worker(items[index]);
      }
    }),
  );
  return results;
}

async function terminateChild(child) {
  if (hasChildClosed(child)) return;
  child.kill("SIGTERM");
  if (await waitForClose(child, 1_000)) return;
  child.kill("SIGKILL");
  await waitForClose(child, 1_000);
}

function waitForClose(child, timeoutMs) {
  if (hasChildClosed(child)) return Promise.resolve(true);
  return new Promise((resolvePromise) => {
    const timeout = setTimeout(() => {
      child.off("close", onClose);
      resolvePromise(false);
    }, timeoutMs);
    const onClose = () => {
      clearTimeout(timeout);
      resolvePromise(true);
    };
    child.once("close", onClose);
  });
}

function hasChildClosed(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

async function isCompletePngFile(path) {
  try {
    return isCompletePngBuffer(await readFile(path));
  } catch (error) {
    if (isMissingFileError(error)) return false;
    throw error;
  }
}

function isCompletePngBuffer(buffer) {
  return (
    parsePngDimensions(buffer) !== undefined &&
    buffer.length >= 12 &&
    buffer.subarray(buffer.length - 8, buffer.length - 4).toString("ascii") ===
      "IEND"
  );
}

function parsePngDimensions(buffer) {
  if (
    buffer.length < 24 ||
    buffer.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a"
  ) {
    return undefined;
  }
  return {
    height: buffer.readUInt32BE(20),
    width: buffer.readUInt32BE(16),
  };
}

async function copyIfPresent(source, target) {
  try {
    await mkdir(dirname(target), { recursive: true });
    await copyFile(source, target);
  } catch (error) {
    if (!isMissingFileError(error)) throw error;
  }
}

async function copyValidJsonIfPresent(source, target) {
  try {
    const contents = await readFile(source, "utf8");
    JSON.parse(contents);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, contents, "utf8");
  } catch (error) {
    if (!isMissingFileError(error) && !(error instanceof SyntaxError)) {
      throw error;
    }
  }
}

async function persistModelsCache(source, target) {
  const contents = await readFile(source, "utf8");
  JSON.parse(contents);
  await mkdir(dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, contents, "utf8");
  await rename(temporary, target);
}

async function writeJsonAtomic(target, value) {
  await mkdir(dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(temporary, target);
}

function parseDataUrl(dataUrl) {
  const match = dataUrl.match(/^data:([^;,]+)(;base64)?,(.*)$/s);
  if (!match) throw new Error("Invalid reference image data URL.");
  return {
    buffer: match[2]
      ? Buffer.from(match[3] ?? "", "base64")
      : Buffer.from(decodeURIComponent(match[3] ?? ""), "utf8"),
    mimeType: match[1] ?? "image/png",
  };
}

function extensionForMimeType(mimeType) {
  if (mimeType === "image/jpeg" || mimeType === "image/jpg") return "jpg";
  if (mimeType === "image/webp") return "webp";
  if (mimeType === "image/gif") return "gif";
  return "png";
}

function safeFilename(id) {
  const filename = id
    .trim()
    .replace(/[^\p{L}\p{N}._-]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120);
  if (!filename || filename === "." || filename === "..") {
    throw new Error(`Task id cannot be converted to a safe filename: ${id}`);
  }
  return filename;
}

function requiredString(value, label) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  return value.trim();
}

function optionalString(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("Optional string fields must be non-empty strings.");
  }
  return value.trim();
}

function positiveInteger(value, name) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`--${name} must be a positive integer.`);
  }
  return parsed;
}

async function fileExists(path) {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (isMissingFileError(error)) return false;
    throw error;
  }
}

function isMissingFileError(error) {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT",
  );
}

function appendTail(existing, chunk) {
  return `${existing}${chunk}`.slice(-64_000);
}

function tail(value) {
  return value.trim().slice(-8_000);
}

function delay(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function printEvent(event, data) {
  console.log(JSON.stringify({ event, ...data }));
}
