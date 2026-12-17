import { previewPathPrefix } from "@/lib/preview-path-prefix";

type ProgressFn = (label: string, ratio: number) => void;

type FfmpegApi = {
  loaded: boolean;
  load: (config?: { coreURL?: string; wasmURL?: string }) => Promise<boolean>;
  writeFile: (path: string, data: Uint8Array) => Promise<boolean>;
  readFile: (path: string) => Promise<Uint8Array | string>;
  deleteFile: (path: string) => Promise<boolean>;
  exec: (args: string[], timeout?: number) => Promise<number>;
  on: (event: "progress", cb: (ev: { progress: number }) => void) => void;
  off: (event: "progress", cb: (ev: { progress: number }) => void) => void;
};

const FFMPEG_CORE_VERSION = "0.12.9";
const CDN_ESM_BASE = `https://cdn.jsdelivr.net/npm/@ffmpeg/core@${FFMPEG_CORE_VERSION}/dist/esm`;

let ffmpegPromise: Promise<FfmpegApi> | null = null;
let queue: Promise<unknown> = Promise.resolve();

function assetUrl(path: string): string {
  const prefix = previewPathPrefix(window.location.hostname, window.location.pathname) ?? "";
  const base = import.meta.env.BASE_URL || "/";
  const normalizedBase = base.endsWith("/") ? base : `${base}/`;
  return `${prefix}${normalizedBase}${path.replace(/^\//, "")}`;
}

function looksLikeHtml(bytes: Uint8Array): boolean {
  const sample = new TextDecoder().decode(bytes.subarray(0, 64)).trimStart().toLowerCase();
  return sample.startsWith("<!doctype") || sample.startsWith("<html");
}

function looksLikeWasm(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x00 &&
    bytes[1] === 0x61 &&
    bytes[2] === 0x73 &&
    bytes[3] === 0x6d
  );
}

async function fetchBytes(
  url: string,
  kind: "js" | "wasm",
  onRatio: (ratio: number) => void,
): Promise<ArrayBuffer> {
  let response: Response | undefined;
  try {
    const cache = await caches.open("uac-ffmpeg-v2");
    const cached = await cache.match(url);
    if (cached) {
      response = cached;
    } else {
      const net = await fetch(url);
      if (!net.ok) throw new Error(`asset ${net.status}`);
      try {
        await cache.put(url, net.clone());
      } catch {
        /* private mode or opaque response */
      }
      response = net;
    }
  } catch {
    const net = await fetch(url);
    if (!net.ok) throw new Error(`asset ${net.status}`);
    response = net;
  }

  const total = Number(response.headers.get("content-length") || 0);
  const reader = response.body?.getReader();
  let merged: Uint8Array;
  if (!reader) {
    merged = new Uint8Array(await response.arrayBuffer());
    onRatio(1);
  } else {
    const chunks: Uint8Array[] = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        received += value.byteLength;
        if (total > 0) onRatio(Math.min(1, received / total));
      }
    }
    merged = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    onRatio(1);
  }

  if (kind === "js" && looksLikeHtml(merged)) {
    throw new Error("ffmpeg-core.js returned HTML instead of JavaScript");
  }
  if (kind === "wasm" && !looksLikeWasm(merged)) {
    throw new Error("ffmpeg-core.wasm is invalid or returned HTML");
  }

  const copy = new ArrayBuffer(merged.byteLength);
  new Uint8Array(copy).set(merged);
  return copy;
}

/**
 * Ensure UMD ffmpeg-core.js also works if @ffmpeg/ffmpeg loads it inside an
 * ES module worker (`import(coreURL)`), where `var createFFmpegCore` has no
 * default export.
 */
function toModuleSafeCoreBlob(rawBytes: ArrayBuffer): string {
  const source = new TextDecoder().decode(rawBytes);
  const hasExport = /\bexport\s+default\b/.test(source);
  const wrapped = hasExport
    ? source
    : `${source}\nexport default createFFmpegCore;\n`;
  return URL.createObjectURL(new Blob([wrapped], { type: "text/javascript" }));
}

async function tryLoadFrom(
  ffmpeg: FfmpegApi,
  coreSource: string,
  wasmSource: string,
  onProgress: ProgressFn,
  wrapAsEsm: boolean,
): Promise<void> {
  const coreBytes = await fetchBytes(coreSource, "js", () => {});
  const wasmBytes = await fetchBytes(wasmSource, "wasm", (ratio) => {
    onProgress("Loading format support...", 0.05 + ratio * 0.9);
  });

  const coreURL = wrapAsEsm
    ? toModuleSafeCoreBlob(coreBytes)
    : URL.createObjectURL(new Blob([coreBytes], { type: "text/javascript" }));
  const wasmURL = URL.createObjectURL(new Blob([wasmBytes], { type: "application/wasm" }));

  try {
    await ffmpeg.load({ coreURL, wasmURL });
  } finally {
    URL.revokeObjectURL(coreURL);
    URL.revokeObjectURL(wasmURL);
  }
}

async function loadFfmpeg(onProgress: ProgressFn): Promise<FfmpegApi> {
  if (!ffmpegPromise) {
    ffmpegPromise = (async () => {
      onProgress("Loading format support...", 0.02);
      const { FFmpeg } = await import("@ffmpeg/ffmpeg");
      const localCore = assetUrl("ffmpeg/ffmpeg-core.js");
      const localWasm = assetUrl("ffmpeg/ffmpeg-core.wasm");

      const attempts: Array<{ core: string; wasm: string; esm: boolean }> = [
        // 1) Local file wrapped with `export default` for Vite ES module workers
        { core: localCore, wasm: localWasm, esm: true },
        // 2) Local file as classic UMD script (for classic workers / importScripts)
        { core: localCore, wasm: localWasm, esm: false },
        // 3) Official ESM build from CDN matching @ffmpeg/core 0.12.9
        {
          core: `${CDN_ESM_BASE}/ffmpeg-core.js`,
          wasm: `${CDN_ESM_BASE}/ffmpeg-core.wasm`,
          esm: true,
        },
      ];

      let lastError: unknown;
      for (const attempt of attempts) {
        const ffmpeg = new FFmpeg() as unknown as FfmpegApi;
        try {
          await tryLoadFrom(ffmpeg, attempt.core, attempt.wasm, onProgress, attempt.esm);
          onProgress("Loading format support...", 1);
          return ffmpeg;
        } catch (err) {
          lastError = err;
        }
      }

      const detail = lastError instanceof Error ? lastError.message : String(lastError);
      throw new Error(`ffmpeg-load: ${detail}`);
    })().catch((error: unknown) => {
      ffmpegPromise = null;
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(detail.startsWith("ffmpeg-load:") ? detail : `ffmpeg-load: ${detail}`);
    });
  }
  return ffmpegPromise;
}

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task);
  queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function extensionOf(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase().replace(/[^a-z0-9]/g, "") ?? "";
  return ext && ext.length <= 5 ? ext : "bin";
}

/** Decode exotic audio containers to a 16-bit WAV blob the browser can play. */
export function decodeWithFfmpeg(file: File, bytes: ArrayBuffer, onProgress: ProgressFn): Promise<ArrayBuffer> {
  return enqueue(async () => {
    let ffmpeg: FfmpegApi;
    try {
      ffmpeg = await loadFfmpeg(onProgress);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Extra format support couldn't load. ${detail}`);
    }
    const input = `input.${extensionOf(file.name)}`;
    const output = "out.wav";
    const onExec = ({ progress }: { progress: number }) => {
      if (progress >= 0 && progress <= 1) onProgress("Decoding audio...", progress);
    };
    ffmpeg.on("progress", onExec);
    try {
      onProgress("Decoding audio...", 0);
      await ffmpeg.writeFile(input, new Uint8Array(bytes));
      const code = await ffmpeg.exec(
        ["-i", input, "-vn", "-acodec", "pcm_s16le", output],
        90_000,
      );
      if (code !== 0) throw new Error("bad exit");
      const data = await ffmpeg.readFile(output);
      if (!(data instanceof Uint8Array) || data.byteLength < 44) throw new Error("empty");
      const copy = new ArrayBuffer(data.byteLength);
      new Uint8Array(copy).set(data);
      return copy;
    } catch {
      throw new Error("This audio format isn't supported on this device.");
    } finally {
      ffmpeg.off("progress", onExec);
      await ffmpeg.deleteFile(input).catch(() => false);
      await ffmpeg.deleteFile(output).catch(() => false);
    }
  });
}

/** Encode a 16-bit WAV buffer into an MP3 file via FFmpeg (libmp3lame). */
export function encodeWavToMp3(
  wavBytes: ArrayBuffer,
  onProgress: (ratio: number) => void,
): Promise<ArrayBuffer> {
  return enqueue(async () => {
    let ffmpeg: FfmpegApi;
    try {
      ffmpeg = await loadFfmpeg((_label, ratio) => onProgress(ratio * 0.25));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`MP3 encoder couldn't load. ${detail}`);
    }
    const input = "encode_in.wav";
    const output = "encode_out.mp3";
    const onExec = ({ progress }: { progress: number }) => {
      if (progress >= 0 && progress <= 1) onProgress(0.25 + progress * 0.75);
    };
    ffmpeg.on("progress", onExec);
    try {
      onProgress(0.25);
      await ffmpeg.writeFile(input, new Uint8Array(wavBytes));
      const code = await ffmpeg.exec(
        ["-i", input, "-vn", "-c:a", "libmp3lame", "-b:a", "192k", output],
        120_000,
      );
      if (code !== 0) throw new Error("bad exit");
      const data = await ffmpeg.readFile(output);
      if (!(data instanceof Uint8Array) || data.byteLength < 64) throw new Error("empty");
      const copy = new ArrayBuffer(data.byteLength);
      new Uint8Array(copy).set(data);
      onProgress(1);
      return copy;
    } catch {
      throw new Error("Failed to encode audio to MP3.");
    } finally {
      ffmpeg.off("progress", onExec);
      await ffmpeg.deleteFile(input).catch(() => false);
      await ffmpeg.deleteFile(output).catch(() => false);
    }
  });
}
