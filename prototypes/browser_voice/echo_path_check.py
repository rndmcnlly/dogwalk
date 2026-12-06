# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright>=1.52,<2"]
# ///
"""Measure whether each reply path is inside Chrome's echo-cancellation reference.

Uses the Mac's speakers and microphone, so run it in a quiet room with the
output volume at its normal level. It plays the same Samantha phrase through
Web Audio and through speechSynthesis, with capture echo cancellation on and
off, and reports the microphone residual during playback.

    uv run --script prototypes/browser_voice/echo_path_check.py
"""

import functools
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import statistics
import subprocess
import tempfile
import threading

from playwright.sync_api import sync_playwright


TEXT = ("The lighthouse stood on the jagged promontory for over a century, "
        "its beam cutting through the Atlantic fog.")
PAGE = """<!doctype html>
<meta charset="utf-8"><title>echo path probe</title>
<style>body{font:16px system-ui;margin:2rem}button{font:inherit;padding:.5em 1em}</style>
<button id="run">run</button>
<script>
let stream, source, analyser, timer, samples;
const now = () => performance.now();
async function capture(ec) {
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = await navigator.mediaDevices.getUserMedia({
    audio: {channelCount: 1, echoCancellation: ec, noiseSuppression: true, autoGainControl: true},
  });
  const track = stream.getAudioTracks()[0];
  const ctx = new AudioContext();
  await ctx.resume();
  source = ctx.createMediaStreamSource(stream);
  analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  source.connect(analyser);
  samples = [];
  const buf = new Float32Array(analyser.fftSize);
  timer = setInterval(() => {
    analyser.getFloatTimeDomainData(buf);
    let sum = 0;
    for (const v of buf) sum += v * v;
    samples.push({t: now(), rms: Math.sqrt(sum / buf.length)});
  }, 20);
  return {settings: track.getSettings(), sampleRate: ctx.sampleRate};
}
async function playPcm(url) {
  const ctx = new AudioContext();
  await ctx.resume();
  const audio = await ctx.decodeAudioData(await (await fetch(url)).arrayBuffer());
  const src = ctx.createBufferSource();
  const gain = ctx.createGain();
  gain.gain.value = 0.9;
  src.buffer = audio;
  src.connect(gain).connect(ctx.destination);
  const start = now();
  src.start();
  await new Promise((resolve) => { src.onended = resolve; });
  return {start, end: now(), duration: audio.duration};
}
async function playSpeech(text) {
  const voices = speechSynthesis.getVoices();
  const voice = voices.find((v) => v.name === "Samantha") || voices.find((v) => v.localService) || voices[0];
  const u = new SpeechSynthesisUtterance(text);
  if (voice) u.voice = voice;
  const result = {start: now(), end: null, voice: voice?.name};
  const ended = new Promise((resolve) => {
    u.onend = () => { result.end = now(); resolve(); };
    u.onerror = (e) => { result.error = e.error; result.end = now(); resolve(); };
  });
  speechSynthesis.speak(u);
  await ended;
  return result;
}
window.runCondition = async (mode, ec, text, url) => {
  const setup = await capture(ec);
  await new Promise((r) => setTimeout(r, 700));
  const playback = mode === "pcm" ? await playPcm(url) : await playSpeech(text);
  await new Promise((r) => setTimeout(r, 500));
  clearInterval(timer);
  source.disconnect();
  return {mode, ec, settings: setup.settings, sampleRate: setup.sampleRate,
          playback, samples};
};
document.getElementById("run").textContent = "ready";
</script>"""


def stats(samples, lo, hi, skip=0.2):
    values = [s["rms"] for s in samples if lo + skip * 1000 <= s["t"] <= hi]
    return {
        "median": round(statistics.median(values), 5) if values else None,
        "p90": round(sorted(values)[int(len(values) * 0.9)], 5) if values else None,
    }


def main():
    with tempfile.TemporaryDirectory(prefix="dogwalk-echo-path-") as tmp:
        root = Path(tmp)
        (root / "probe.html").write_text(PAGE)
        subprocess.run([
            "/usr/bin/say", "-v", "Samantha", "-o", str(root / "probe.wav"),
            "--file-format=WAVE", "--data-format=LEI16@22050", "--", TEXT,
        ], check=True)
        handler = functools.partial(SimpleHTTPRequestHandler, directory=str(root))
        server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        port = server.server_address[1]
        origin = f"http://127.0.0.1:{port}"
        try:
            with sync_playwright() as p:
                browser = p.chromium.launch(
                    channel="chrome", headless=False,
                    args=["--use-fake-ui-for-media-stream",
                          "--autoplay-policy=no-user-gesture-required"],
                )
                context = browser.new_context()
                context.grant_permissions(["microphone"], origin=origin)
                page = context.new_page()
                page.goto(origin + "/probe.html")
                page.get_by_role("button", name="ready").click()
                page.evaluate("""async () => {
                  if (!speechSynthesis.getVoices().length) {
                    await new Promise((resolve) => {
                      speechSynthesis.addEventListener("voiceschanged", resolve, {once: true});
                      setTimeout(resolve, 1000);
                    });
                  }
                }""")
                results = []
                for mode, ec in [("pcm", True), ("pcm", False),
                                 ("speech", True), ("speech", False)]:
                    result = page.evaluate(
                        "([mode, ec, text, url]) => runCondition(mode, ec, text, url)",
                        [mode, ec, TEXT, "/probe.wav"],
                    )
                    baseline = stats(result["samples"],
                                     result["playback"]["start"] - 600,
                                     result["playback"]["start"], skip=0)
                    during = stats(result["samples"], result["playback"]["start"],
                                   result["playback"]["end"])
                    results.append({"mode": mode, "echoCancellation": ec,
                                    "settings": result["settings"],
                                    "baseline": baseline, "during": during,
                                    "playback_ms": round(result["playback"]["end"]
                                                         - result["playback"]["start"])})
                    print(json.dumps(results[-1]), flush=True)
                browser.close()
            print(json.dumps(results, indent=2))
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    main()
