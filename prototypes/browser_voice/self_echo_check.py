# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright>=1.52,<2"]
# ///
"""Replay the assistant's own reply into the microphone and report what is heard.

This is the mechanism check for self-barge-in. Chrome's real echo cancellation
is bypassed because the microphone is replaced by a Web Audio MediaStream, the
same seam the playtest uses. That is deliberate: it tests the recognizer and
the speaking-state gate against the worst case, where the reply reaches the
microphone at full level.

Scenarios, each on a fresh conversation:

  during  stream each reply clause back into the microphone while it plays.
          Full duplex should interrupt itself. Self-speech should gate the
          correlated frames. Half duplex should ignore the microphone.
  after   let one full reply finish, then feed all of its PCM into the
          microphone at once. This shows which words the assistant hears and
          whether they become a transcript, an endpoint and a delegation.

Run all policies and both scenarios:

  uv run --script prototypes/browser_voice/self_echo_check.py \
    --url http://127.0.0.1:8773 --all

A single case:

  uv run --script prototypes/browser_voice/self_echo_check.py \
    --url http://127.0.0.1:8773 --policy self-speech --scenario during

The demo server must be running and the log records every head frame, so the
downloaded trace is the evidence for the gate decisions.
"""

import argparse
import base64
import contextlib
import json
from pathlib import Path
import struct
import time

from playwright.sync_api import sync_playwright


POLICIES = ("full-duplex", "self-speech", "half-duplex")
PROMPT = ("Tell me a two sentence story about a lighthouse. "
          "Say both sentences clearly, then stop.")

DRIVER = """
Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
  value: async () => {
    window.inputAudio = new AudioContext({sampleRate: 16000});
    window.inputStream = window.inputAudio.createMediaStreamDestination();
    await window.inputAudio.resume();
    return window.inputStream.stream;
  },
});
window.playFixture = async (b64) => {
  const buf = Uint8Array.from(atob(b64), c => c.charCodeAt(0)).buffer;
  const clip = await inputAudio.decodeAudioData(buf);
  const source = inputAudio.createBufferSource();
  source.buffer = clip;
  source.connect(inputStream);
  const start = inputAudio.currentTime + 0.03;
  const startMs = performance.now() + 30;
  source.start(start);
  return {start: startMs, end: startMs + clip.duration * 1000};
};
window.echoAt = 0;
window.feedEcho = async (b64s, delay = 0.05) => {
  const decoded = [];
  for (const b64 of b64s) {
    const buf = Uint8Array.from(atob(b64), c => c.charCodeAt(0)).buffer;
    decoded.push(await inputAudio.decodeAudioData(buf));
  }
  const now = inputAudio.currentTime;
  let at = Math.max(now + delay, window.echoAt || 0);
  const startCtx = at;
  for (const clip of decoded) {
    const source = inputAudio.createBufferSource();
    source.buffer = clip;
    source.connect(inputStream);
    source.start(at);
    at += clip.duration;
  }
  window.echoAt = at;
  return {start: performance.now() + (startCtx - now) * 1000,
          end: performance.now() + (at - now) * 1000,
          clips: decoded.length,
          durations: decoded.map((clip) => clip.duration),
          state: inputAudio.state,
          currentTime: inputAudio.currentTime,
          echoAt: window.echoAt};
};
"""


def wav_text(events, generation):
    return [event["text"] for event in events
            if event["kind"] in ("audio_ready", "speech_clause")
            and event.get("generation") == generation]


def tokens(text):
    import re
    stop = set("a an and are as at be but by for from had has have he her here "
               "him his i if in into is it its just me my no not of on or our "
               "she so than that the their them there they this to was we were "
               "what when where which who will with you your".split())
    return {word for word in re.findall(r"[a-z0-9']+", text.lower())
            if word not in stop}


def summary(events, reply, echo, scenario, policy):
    cutoff = echo.get("feed_time") if echo else None

    def after(event):
        return cutoff is None or event.get("_arrival", 0) >= cutoff - 0.2

    interrupted = next((e for e in events if e["kind"] == "interrupted"), None)
    endpoints = [e for e in events if e["kind"] == "endpoint" and after(e)]
    transcripts = [e for e in events if e["kind"] == "transcript" and after(e)]
    ignored = [e for e in events if e["kind"] == "self_transcript_ignored" and after(e)]
    heads = [e for e in events if e["kind"] == "head"]
    gated = [e for e in heads if e.get("gate")]
    scores = [e["self_score"] for e in heads if e.get("self_score") is not None]
    endpoint = endpoints[0] if endpoints else None
    transcript = transcripts[0] if transcripts else None
    reply_tokens = tokens(" ".join(reply))
    heard = tokens(transcript["text"]) if transcript else set()
    overlap = len(reply_tokens & heard) / len(heard) if heard else None
    return {
        "policy": policy,
        "scenario": scenario,
        "reply_clauses": len(reply),
        "reply_words": len(tokens(" ".join(reply))),
        "interrupted": None if not interrupted else {
            "generation": interrupted.get("generation"),
            "audio_ms": interrupted.get("audio_ms"),
            "was_speaking": interrupted.get("was_speaking"),
            "self_score": interrupted.get("self_score"),
            "trigger_rms": interrupted.get("trigger_rms"),
            "self_frames": interrupted.get("self_frames"),
            "ms_after_echo_start": round(
                (interrupted.get("_arrival", 0) - echo["feed_time"]) * 1000)
            if echo and echo.get("feed_time") and interrupted.get("_arrival") else None,
        },
        "endpoint": None if not endpoint else {
            "reason": endpoint.get("reason"),
            "audio_ms": endpoint.get("audio_ms"),
            "was_speaking": endpoint.get("was_speaking"),
            "gap_ms": endpoint.get("gap_ms"),
            "self_score": endpoint.get("self_score"),
            "self_frames": endpoint.get("self_frames"),
        },
        "transcript": None if not transcript else {
            "text": transcript["text"],
            "self_overlap": transcript.get("self_overlap"),
            "was_speaking": transcript.get("was_speaking"),
            "gap_ms": transcript.get("gap_ms"),
        },
        "ignored_echo_transcripts": [e["text"] for e in ignored],
        "delegated": any(e["kind"] == "delegated" and after(e) for e in events),
        "head_frames": len(heads),
        "gated_frames": len(gated),
        "gate_labels": sorted({e["gate"] for e in gated if e.get("gate")}),
        "mean_self_score": round(sum(scores) / len(scores), 2) if scores else None,
        "max_self_score": round(max(scores), 2) if scores else None,
    }


class Trial:
    def __init__(self, context, options, policy, scenario):
        self.page = context.new_page()
        self.page.add_init_script(DRIVER)
        self.events = []
        self.reply = []
        self.clips = []
        self.pending = []
        self.echo = None
        self.feed_time = None
        self.page.on("pageerror", lambda error: print(f"Browser error: {error}", flush=True))
        self.page.on("websocket", self._socket)
        self.page.goto(f"{options.url.rstrip('/')}/?tts=pcm&policy={policy}")
        self.page.get_by_role("button", name="Start microphone").click()

    def _socket(self, socket):
        def receive(payload):
            if isinstance(payload, str):
                event = json.loads(payload)
                event["_arrival"] = time.monotonic()
                self.events.append(event)
                if event["kind"] in ("audio_ready", "speech_clause"):
                    self.reply.append(event)
                if event["kind"] == "self_transcript_ignored":
                    print("  ignored echo: " + event["text"], flush=True)
            else:
                generation, _clip = struct.unpack("!II", payload[:8])
                if generation == 1:
                    b64 = base64.b64encode(payload[8:]).decode()
                    self.clips.append(b64)
                    self.pending.append(b64)
        socket.on("framereceived", receive)

    def pump(self, predicate, timeout, feed=False):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if feed:
                while self.pending:
                    b64 = self.pending.pop(0)
                    if self.feed_time is None:
                        self.feed_time = time.monotonic()
                    result = self.page.evaluate(
                        "([b64]) => feedEcho([b64], 0.06)", [b64])
                    if self.echo is None:
                        self.echo = result
            for event in list(self.events):
                if event["kind"] == "error":
                    raise RuntimeError(event["text"])
                if predicate(event):
                    return event
            self.page.wait_for_timeout(25)
        return None

    def play_prompt(self):
        return self.page.evaluate("b64 => playFixture(b64)", self.prompt_b64)

    def save(self, path):
        with self.page.expect_download() as downloaded:
            self.page.get_by_role("button", name="Download trace").click()
        downloaded.value.save_as(path)
        # The downloaded trace is the browser view; the server's head fields
        # arrive over the same socket and are already in self.events.

    def close(self):
        self.page.get_by_role("button", name="End conversation").click()
        self.page.close()


def run_case(context, options, policy, scenario, phrase):
    trial = Trial(context, options, policy, scenario)
    trial.prompt_b64 = phrase
    try:
        if not trial.pump(lambda e: e["kind"] == "head_ready", 20):
            raise RuntimeError("no turn head")
        trial.play_prompt()
        if scenario == "during":
            trial.pump(lambda e: e["kind"] == "playback_start" and e.get("generation") == 1, 20)
            cut = trial.pump(lambda e: e["kind"] == "interrupted"
                             and e.get("_arrival", 0) >= (trial.feed_time or 0), 8, feed=True)
            if cut is None:
                trial.pump(lambda e: e["kind"] in ("playback_end", "generation_done")
                           and e.get("generation") == 1, 10, feed=True)
            trial.pump(lambda e: e["kind"] in (
                "transcript", "self_transcript_ignored")
                and e.get("_arrival", 0) >= (trial.feed_time or 0), 12)
        else:
            trial.pump(lambda e: e["kind"] == "generation_done" and e.get("generation") == 1, 30)
            max_clip = max((e.get("clip") for e in trial.events
                            if e["kind"] == "audio_ready" and e.get("generation") == 1),
                           default=None)
            trial.pump(lambda e: e["kind"] == "playback_end" and e.get("clip") == max_clip, 30)
            if trial.clips:
                trial.feed_time = time.monotonic()
                trial.echo = trial.page.evaluate(
                    "(clips) => feedEcho(clips, 0.10)", trial.clips)
                print(f"  echo: {json.dumps(trial.echo)}", flush=True)
                trial.pump(lambda e: e["kind"] in (
                    "transcript", "self_transcript_ignored")
                    and e.get("_arrival", 0) >= trial.feed_time, 24)
                print("  diag: " + json.dumps(trial.page.evaluate("""() => ({
                  call: !!window.__call,
                  mainAudio: window.__call?.audio?.state,
                  track: window.__call?.stream?.getAudioTracks()[0]?.readyState,
                  socket: window.__call?.socket?.readyState,
                  inputAudio: window.inputAudio?.state,
                  echoAt: window.echoAt,
                })""")), flush=True)
        if trial.echo is None:
            trial.echo = {}
        if trial.feed_time is not None:
            trial.echo["feed_time"] = trial.feed_time
        trace = Path(options.trace_dir) / f"browser-voice-self-echo-{policy}-{scenario}.json"
        trial.save(trace)
        return summary(trial.events, wav_text(trial.events, 1), trial.echo,
                       scenario, policy)
    finally:
        with contextlib.suppress(Exception):
            trial.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default="http://127.0.0.1:8772")
    parser.add_argument("--policy", choices=POLICIES, action="append")
    parser.add_argument("--scenario", choices=("during", "after"), action="append")
    parser.add_argument("--all", action="store_true")
    parser.add_argument("--headed", action="store_true")
    parser.add_argument("--trace-dir", default=".local")
    options = parser.parse_args()
    policies = POLICIES if options.all or not options.policy else options.policy
    scenarios = ("during", "after") if options.all or not options.scenario else options.scenario
    Path(options.trace_dir).mkdir(parents=True, exist_ok=True)
    phrase = PROMPT
    # Synthesise the prompt as the synthetic microphone fixture.
    import subprocess
    import tempfile
    with tempfile.TemporaryDirectory(prefix="dogwalk-self-echo-") as tmp:
        prompt_wav = Path(tmp) / "prompt.wav"
        subprocess.run([
            "/usr/bin/say", "-v", "Samantha", "-r", "185", "-o", str(prompt_wav),
            "--file-format=WAVE", "--data-format=LEI16@16000", "--", phrase,
        ], check=True)
        prompt_audio = base64.b64encode(prompt_wav.read_bytes()).decode()

    results = []
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel="chrome", headless=not options.headed)
        context = browser.new_context()
        for policy in policies:
            for scenario in scenarios:
                print(f"== {policy} / {scenario}", flush=True)
                try:
                    result = run_case(context, options, policy, scenario, prompt_audio)
                    results.append(result)
                    print(json.dumps(result), flush=True)
                except Exception as error:
                    print(json.dumps({"policy": policy, "scenario": scenario,
                                      "error": f"{type(error).__name__}: {error}"}),
                          flush=True)
                    results.append({"policy": policy, "scenario": scenario,
                                    "error": str(error)})
        browser.close()
    print(json.dumps(results, indent=2), flush=True)


if __name__ == "__main__":
    main()
