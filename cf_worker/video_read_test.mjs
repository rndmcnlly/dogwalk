import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

const bundle = await build({ entryPoints: ["src/video_read.ts"], bundle: true, format: "esm", write: false });
const { videoRead } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));

// Run the exact Daytona argv locally, including shell quoting and JSON transport.
const original = globalThis.fetch;
globalThis.fetch = async (_, { body }) => {
  const { argv: [cmd, ...args], timeoutMs } = JSON.parse(body);
  const p = spawnSync(cmd, args, { encoding: "utf8", timeout: timeoutMs, maxBuffer: 3 << 20 });
  if (p.error) throw p.error;
  assert.ok(p.stdout.length <= (2 << 20) + 1);
  return Response.json({ state: "terminal", exitCode: p.status, logs: { frames: [{ data: p.stdout + p.stderr }] } });
};
const dir = mkdtempSync(join(process.cwd(), ".video-test-"));
try {
  const clip = join(dir, "a ' $(false) clip.mp4");
  const silent = join(dir, "silent.webm");
  const ffmpeg = (...args) => execFileSync("ffmpeg", ["-v", "error", ...args]);
  ffmpeg("-f", "lavfi", "-i", "testsrc2=size=160x90:rate=12:duration=3",
    "-f", "lavfi", "-i", "sine=duration=3", "-c:v", "mpeg4", "-c:a", "aac", clip);
  ffmpeg("-i", clip, "-an", "-c:v", "libvpx-vp9", silent);
  const read = (call, path = clip) => videoRead({ type: "video_read_call", ...call }, path, { toolbox: "local", headers: {} });
  const metadata = { type: "video_metadata_call" };
  assert.deepEqual(await read(metadata), { duration_seconds: 3, width: 160, height: 90, source_fps: 12, has_audio: true });
  const both = { start_seconds: 1, end_seconds: 3, frames: { fps: 3 }, modalities: ["frames", "audio"] };
  const result = await read(both);
  assert.deepEqual(result.frames.map(f => f.timestamp_seconds), Array.from({ length: 6 }, (_, i) => 1 + i / 3));
  const decode = (url, type) => {
    assert.ok(url.startsWith(`data:${type};base64,`));
    return Buffer.from(url.split(",")[1], "base64");
  };
  const dimensions = frame => execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=width,height",
    "-of", "csv=p=0", "pipe:0"], { input: decode(frame.image_url, "image/jpeg") }).toString().trim();
  for (const frame of result.frames) assert.equal(dimensions(frame), "160,90");
  assert.equal(result.audio.start_seconds, 1);
  const wav = decode(result.audio.audio_url, "audio/wav");
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.readUInt32LE(40), 2 * 16000 * 2);
  assert.deepEqual(Object.keys(await read({ ...both, modalities: ["audio"] })), ["audio"]);
  assert.equal((await read(metadata, silent)).has_audio, false);
  const cropped = await read({ ...both, end_seconds: 5, frames: { fps: 2,
    crop: { x: 100, y: 30, width: 60, height: 60 }, size: { width: 33, height: 33 } } }, silent);
  assert.equal(cropped.audio, undefined);
  assert.deepEqual(cropped.frames.map(f => f.timestamp_seconds), [1, 1.5, 2, 2.5]);
  assert.equal(dimensions(cropped.frames[0]), "33,33");
  await assert.rejects(read({ ...both, modalities: ["audio"] }, silent), /No requested media/);
  await assert.rejects(read({ ...both, modalities: ["audio"], end_seconds: 1.01 }), /No requested media/);
  await assert.rejects(read({ ...both, frames: { fps: 2, crop: { x: 140, y: 0, width: 40, height: 10 } } }), /Crop/);
  await assert.rejects(read({ ...both, frames: { fps: "2;false" } }), /fps/);
  await assert.rejects(read({ ...both, frames: { fps: 60 } }), /too large/);
  // Within the pixel and frame limits, but the encoded bytes alone exceed the budget.
  const noise = join(dir, "noise.mov");
  ffmpeg("-f", "lavfi", "-i", "nullsrc=s=1024x1024:r=12:d=1,noise=alls=100:allf=t+u",
    "-c:v", "mjpeg", "-q:v", "2", noise);
  await assert.rejects(read({ modalities: ["frames"], frames: { fps: 12 } }, noise), /too large/);
  const playlist = join(dir, "private.m3u8");
  writeFileSync(playlist, "#EXTM3U\n#EXT-X-TARGETDURATION:3\n#EXTINF:3,\n" + clip + "\n#EXT-X-ENDLIST\n");
  await assert.rejects(read(metadata, playlist), /^Error: Could not read this video\.[^/]*$/);
  globalThis.fetch = async () => { throw new Error("private diagnostic"); };
  await assert.rejects(read(metadata), /^Error: Could not read this video\.(?!.*private)/);
  console.log("video_read: passed");
} finally {
  globalThis.fetch = original;
  rmSync(dir, { recursive: true, force: true });
}
