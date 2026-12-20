import { execute, type Toolbox } from "./daytona";

const limit = 2 * 1024 * 1024;
const smaller = "Video read too large. Try a shorter interval, lower fps or smaller frame size.";
const unavailable = "Could not read this video. Try a shorter interval or an MP4 with standard codecs.";

// The caller resolves the Workspace path. Pin the same file for probe and decode.
// Keep both intermediate bytes and the complete JSON under bounds in the Sandbox.
const reader = String.raw`
import base64, io, json, math, os, stat, subprocess, sys, wave
path, request = sys.argv[1:]
call = json.loads(request)
limit = ${limit}
fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
if not stat.S_ISREG(os.fstat(fd).st_mode):
    sys.exit(1)
source = ["-protocol_whitelist", "file", "-format_whitelist",
          "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpeg,mpegts,flv,ogg",
          "-max_streams", "32", "-i", f"/dev/fd/{fd}"]

def run(args, cap):
    with subprocess.Popen(args, pass_fds=(fd,), stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL) as p:
        data = p.stdout.read(cap + 1)
        if len(data) > cap:
            p.kill()
            sys.exit(2)
        if p.wait():
            sys.exit(1)
        return data

def emit(value):
    text = json.dumps(value, allow_nan=False, separators=(",", ":"))
    if len(text) > limit:
        sys.exit(2)
    print(text)
    sys.exit(0)

probe = json.loads(run(["ffprobe", "-v", "error", "-of", "json", "-show_entries",
    "format=duration:stream=index,codec_type,width,height,avg_frame_rate,r_frame_rate,duration:stream_disposition=attached_pic:stream_side_data=rotation",
    *source], 65536))
streams = probe["streams"]
video = next(s for s in streams if s["codec_type"] == "video" and not s["disposition"]["attached_pic"])
audio = any(s["codec_type"] == "audio" for s in streams)
width, height = video["width"], video["height"]
if not (0 < width <= 8192 and 0 < height <= 8192 and width * height <= 34000000):
    sys.exit(2)
# ffmpeg autorotates before filtering.
if any(s.get("rotation", 0) % 180 == 90 for s in video.get("side_data_list", [])):
    width, height = height, width
duration = float(video.get("duration") or probe["format"]["duration"])
if not 0 < duration <= 86400:
    sys.exit(1)
if call["type"] == "video_metadata_call":
    for key in ("avg_frame_rate", "r_frame_rate"):
        n, d = map(int, video[key].split("/"))
        if n > 0 and d > 0:
            emit(dict(duration_seconds=duration, width=width, height=height,
                      source_fps=n/d, has_audio=audio))
    sys.exit(1)

start = call["start_seconds"]
end = min(duration, call["end_seconds"] if call["end_seconds"] is not None else duration)
if start >= end:
    sys.exit(3)
if end - start > 60:
    sys.exit(2)
command = ["ffmpeg", "-nostdin", "-v", "error", "-threads", "2", "-filter_threads", "2",
           "-ss", "%.9f" % start, *source]
output = {}
remaining = limit * 3 // 4
def url(kind, data):
    return "data:" + kind + ";base64," + base64.b64encode(data).decode("ascii")

if "frames" in call["modalities"]:
    options = call["frames"]
    fps = options["fps"]
    count = math.ceil((end - start) * fps)
    if count > 64:
        sys.exit(2)
    filters = [f"fps={fps}:start_time=0:round=up:eof_action=pass"]
    crop = options.get("crop")
    if crop is not None:
        x, y, w, h = (crop[k] for k in ("x", "y", "width", "height"))
        if x + w > width or y + h > height:
            sys.exit(4)
        filters.append(f"crop={w}:{h}:{x}:{y}:exact=1")
        width, height = w, h
    size = options.get("size")
    if size is not None:
        width, height = size["width"], size["height"]
        filters.append(f"scale={width}:{height}")
    if max(width, height) > 4096 or width * height * count > 32000000:
        sys.exit(2)
    # Split only our own MJPEG encoder output, never the source bitstream.
    data = run([*command, "-map", "0:" + str(video["index"]), "-vf", ",".join(filters),
                "-frames:v", str(count), "-c:v", "mjpeg", "-q:v", "4", "-threads", "2",
                "-f", "image2pipe", "pipe:1"], remaining)
    remaining -= len(data)
    frames = []
    offset = 0
    while offset < len(data):
        timestamp = start + len(frames) / fps
        if timestamp >= end:
            break
        stop = data.index(b"\xff\xd9", offset) + 2
        if not data.startswith(b"\xff\xd8", offset):
            sys.exit(1)
        frames.append(dict(timestamp_seconds=timestamp, image_url=url("image/jpeg", data[offset:stop])))
        offset = stop
    if frames:
        output["frames"] = frames

if "audio" in call["modalities"] and audio:
    pcm = run([*command, "-map", "0:a:0", "-t", "%.9f" % (end - start),
               "-ac", "1", "-ar", "16000", "-f", "s16le", "pipe:1"], remaining)
    if len(pcm) >= 400: # 12.5 ms of mono 16-bit samples
        buffer = io.BytesIO()
        with wave.open(buffer, "wb") as wav:
            wav.setparams((1, 2, 16000, 0, "NONE", ""))
            wav.writeframes(pcm)
        output["audio"] = dict(start_seconds=start, audio_url=url("audio/wav", buffer.getvalue()))
if not output:
    sys.exit(3)
emit(output)
`;

function quote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export async function videoRead(call: Record<string, any>, path: string, box: Toolbox): Promise<unknown> {
  if (!path.startsWith("/") || path.includes("\0")) throw new Error(unavailable);
  const { type } = call;
  const request: Record<string, unknown> = { type };
  if (type === "video_read_call") {
    const start = call.start_seconds ?? 0, end = call.end_seconds ?? null;
    const modalities = call.modalities ?? ["frames", "audio"];
    if (!Number.isFinite(start) || start < 0 || (end !== null && (!Number.isFinite(end) || end <= start)) ||
        !Array.isArray(modalities) || !modalities.length || modalities.length > 2 ||
        modalities.some(m => m !== "audio" && m !== "frames")) {
      throw new Error("Request frames or audio over a valid video interval.");
    }
    Object.assign(request, { start_seconds: start, end_seconds: end, modalities });
    if (modalities.includes("frames")) {
      const { fps = 1, crop, size } = call.frames ?? {};
      if (!Number.isFinite(fps) || fps < 0.01 || fps > 60) throw new Error("Use 0.01 to 60 fps.");
      const dimension = (n: unknown) => Number.isSafeInteger(n) && Number(n) > 0;
      if ((size != null && (!dimension(size.width) || !dimension(size.height))) ||
          (crop != null && (!dimension(crop.width) || !dimension(crop.height) ||
            !Number.isSafeInteger(crop.x) || crop.x < 0 || !Number.isSafeInteger(crop.y) || crop.y < 0))) {
        throw new Error("Use integer pixel dimensions and a crop inside the frame.");
      }
      request.frames = { fps, crop: crop && { x: crop.x, y: crop.y, width: crop.width, height: crop.height },
        size: size && { width: size.width, height: size.height } };
    }
  } else if (type !== "video_metadata_call") throw new Error("Unknown video request.");

  const script = `python3 -I - ${quote(path)} ${quote(JSON.stringify(request))} 2>/dev/null <<'PY'\n${reader}\nPY`;
  const response = await execute(box, script, 25).catch(() => null);
  if (!response) throw new Error(unavailable);
  const { exitCode, result } = response;
  if (exitCode === 2 || result.trim().length > limit) throw new Error(smaller);
  if (exitCode === 3) throw new Error("No requested media in this interval. Check duration and audio availability.");
  if (exitCode === 4) throw new Error("Crop must fit within the source frame.");
  if (exitCode === 0) {
    // Treat process output as untrusted, even from our own decoder. Never let a
    // Workspace supply remote URLs, file IDs or arbitrary provider input fields.
    try {
      const value = JSON.parse(result);
      if (type === "video_metadata_call") {
        const {duration_seconds,width,height,source_fps,has_audio} = value;
        if ([duration_seconds,width,height,source_fps].every(n => Number.isFinite(n) && n > 0) && typeof has_audio === "boolean")
          return {duration_seconds,width,height,source_fps,has_audio};
      } else {
        const {frames,audio} = value;
        const valid = (url: unknown, prefix: string) => typeof url === "string" && url.startsWith(prefix)
          && /^[A-Za-z0-9+/]+={0,2}$/.test(url.slice(prefix.length));
        if (frames && (!Array.isArray(frames) || frames.length > 64)) throw Error();
        const images = frames?.map(({timestamp_seconds,image_url}: Record<string,unknown>) => {
          if (!Number.isFinite(timestamp_seconds) || !valid(image_url,"data:image/jpeg;base64,")) throw Error();
          return {timestamp_seconds,image_url};
        });
        if (audio && (!Number.isFinite(audio.start_seconds) || !valid(audio.audio_url,"data:audio/wav;base64,"))) throw Error();
        if (images?.length || audio) return {
          ...(images?.length ? {frames:images} : {}),
          ...(audio ? {audio:{start_seconds:audio.start_seconds,audio_url:audio.audio_url}} : {}),
        };
      }
    } catch { /* Keep decoder and transport diagnostics private. */ }
  }
  throw new Error(unavailable);
}
