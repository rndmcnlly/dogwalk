# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright>=1.52,<2"]
# ///
"""Feed three spoken WAV fixtures through Chromium's MediaStream input."""

import argparse
from array import array
import base64
import json
from pathlib import Path
import subprocess
import tempfile
import time
import wave

from playwright.sync_api import sync_playwright


FIXTURES = (
    "Remember the code word cobalt. Tell me a long story about a lighthouse, at least four sentences.",
    "No, stop the story. Change the code word to amber. Just acknowledge the change.",
    "What is the code word now?",
)

DRIVER = """
document.addEventListener("click", (event) => {
  if (event.target.id === "start") window.microphoneClickAt = performance.now();
}, true);
Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
  value: async () => {
    window.inputAudio = new AudioContext({sampleRate: 16000});
    window.inputStream = inputAudio.createMediaStreamDestination();
    await inputAudio.resume();
    return inputStream.stream;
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
"""


def fixtures(directory):
    audio = []
    for index, phrase in enumerate(FIXTURES):
        path = directory / f"input-{index}.wav"
        subprocess.run([
            "/usr/bin/say", "-v", "Samantha", "-r", "185", "-o", str(path),
            "--file-format=WAVE", "--data-format=LEI16@16000", "--", phrase,
        ], check=True)
        with wave.open(str(path), "rb") as source:
            samples = array("h", source.readframes(source.getnframes()))
        last = max(index for index, value in enumerate(samples) if abs(value) >= 120)
        with wave.open(str(path), "wb") as output:
            output.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
            output.writeframes(samples[:last + 1].tobytes())
        audio.append(base64.b64encode(path.read_bytes()).decode())
    return audio


def run(options, phrases):
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel="chrome", headless=not options.headed)
        page = browser.new_page()
        page.add_init_script(DRIVER)
        events = []

        def receive(payload):
            if isinstance(payload, str):
                event = json.loads(payload)
                events.append(event)
                if event["kind"] != "head":
                    print(json.dumps(event), flush=True)

        page.on("websocket", lambda socket: socket.on("framereceived", receive))
        page.on("pageerror", lambda error: print(f"Browser error: {error}", flush=True))

        def expect(predicate, timeout=30):
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                for event in events:
                    if event["kind"] == "error":
                        raise RuntimeError(event["text"])
                    if predicate(event):
                        return event
                page.wait_for_timeout(25)
            raise RuntimeError(f"Expected event did not arrive: {page.locator('#status').inner_text()}")

        def expect_kind(kind, gen=None, timeout=30):
            return expect(lambda event: event["kind"] == kind
                          and (gen is None or event.get("generation") == gen), timeout)

        def play_turns():
            expect_kind("head_ready")
            inputs = [page.evaluate("playFixture", phrases[0])]
            expect_kind("playback_start", 1)
            inputs.append(page.evaluate("playFixture", phrases[1]))
            cut = expect_kind("interrupted", 1)
            expect_kind("playback_end", 2)
            expect_kind("generation_done", 2)
            page.wait_for_timeout(750)
            inputs.append(page.evaluate("playFixture", phrases[2]))
            expect_kind("playback_end", 3)
            expect_kind("generation_done", 3)
            assert "cobalt" in expect_kind("transcript", 1)["text"].lower()
            assert "amber" in expect_kind("transcript", 2)["text"].lower()
            final_clauses = [event["text"] for event in events
                             if event["kind"] in ("speech_clause", "audio_ready")
                             and event.get("generation") == 3]
            assert "amber" in " ".join(final_clauses).lower(), final_clauses
            assert not any(event["ms"] > cut["ms"] and event["kind"] == "playback_start"
                           and event.get("generation") == 1 for event in events)
            return inputs

        page.goto(options.url)
        page.get_by_role("button", name="Start microphone").click()
        try:
            inputs = play_turns()
        finally:
            with page.expect_download() as downloaded:
                page.get_by_role("button", name="Download trace").click()
            downloaded.value.save_as(options.trace)
        trace = json.loads(Path(options.trace).read_text())
        click_clock = page.evaluate("window.microphoneClickAt")

        def traced(kind, generation):
            return next(event for event in trace
                        if event["kind"] == kind and event.get("generation") == generation)

        def since(event, start_ms):
            return round(event["browser_ms"] + click_clock - start_ms)

        playback_kind = "tts_callback_start" if any(
            event["kind"] == "speech_clause" for event in trace
        ) else "audio_signal"
        for generation, input_time in enumerate(inputs, start=1):
            onset = traced(playback_kind, generation)
            end = traced("endpoint", generation)
            delegation = traced("delegated", generation)
            token = traced("first_token", generation)
            timings = {
                "turn": generation, "endpoint_reason": end["reason"],
                "fixture_end_to_endpoint_ms": since(end, input_time["end"]),
                "endpoint_to_delegation_ms": delegation["ms"] - end["ms"],
                "delegation_to_first_token_ms": token["ms"] - delegation["ms"],
                "output_marker": playback_kind,
                "fixture_end_to_output_ms": since(onset, input_time["end"]),
            }
            print(json.dumps(timings), flush=True)
        print(json.dumps({"correction_onset_to_local_cancel_ms":
                          since(traced("tts_local_cancel", 1), inputs[1]["start"])}), flush=True)
        page.get_by_role("button", name="End conversation").click()
        browser.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default="http://127.0.0.1:8772/?tts=pcm")
    parser.add_argument("--headed", action="store_true")
    parser.add_argument("--trace", required=True)
    options = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="dogwalk-fixtures-") as tmp:
        run(options, fixtures(Path(tmp)))
