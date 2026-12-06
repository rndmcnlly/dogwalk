# /// script
# requires-python = ">=3.11"
# dependencies = ["aiohttp>=3.12,<4", "numpy>=1.26,<3"]
# ///
"""Loopback-only browser voice experiment. No Dogwalk service dependencies."""

import argparse
import asyncio
from collections import deque
import contextlib
import io
import json
import math
import os
from pathlib import Path
import re
import struct
import tempfile
import time
import uuid
import wave

import aiohttp
from aiohttp import web
import numpy as np


HERE = Path(__file__).parent
HEAD_NAMES = ("speaking", "complete", "incomplete", "backchannel", "wait",
              "ant80", "ant160", "ant240")
FRAME_MS = 80
DELAY_FRAMES = 6
# Acoustic guard for head-only hallucinations on digital silence. The head
# still decides which voiced sound actually counts as an interruption.
MIN_VOICED_RMS = 83  # about -52 dBFS
ENDPOINT_RMS = 412  # about -38 dBFS; ordinary room noise does not veto a turn
POLICIES = ("full-duplex", "self-speech", "half-duplex")
# Self-speech gating compares the microphone against the PCM the browser is
# playing. Above this normalised correlation, and while the microphone is not
# much louder than the reference, a frame is treated as the assistant's echo.
SELF_CORRELATION = 0.7
# A near-perfect match is the reply whatever its level: microphone gain can
# make the echo louder than the reference without changing what it is.
SELF_STRONG_CORRELATION = 0.85
SELF_LOUDNESS_RATIO = 2.2
SELF_RATIO_FLOOR = 0.5
SELF_TAIL_MS = 500
# Wide enough for device latency, room distance and the drift that appears when
# the browser moves from one clause to the next while the microphone is still
# hearing the tail of the clause before it.
SELF_LAG_MS = 1200
# A reply that finished this recently is still the likely source of a
# transcript that repeats it nearly word for word.
SELF_ECHO_GRACE_MS = 3000
# A voice much quieter than the assistant is not a barge-in. This also absorbs
# the decaying tail of a reply when its autocorrelation has already fallen.
BARGE_IN_RMS = 1500  # about -26.8 dBFS
# speechSynthesis cannot be compared with a reference because Chrome does not
# expose its PCM. In that mode self-speech gating falls back to: ignore quiet
# frames during playback, let a loud sustained voice through as barge-in.
BROWSER_TTS_LOUD_RMS = 8000  # about -12 dBFS
STOPWORDS = frozenset(
    "a an and are as at be but by for from had has have he her here here's hers "
    "him his i i'll i'm if in into is it its just me my no not now of on or our "
    "she so than that the their them there they this to was we were what when "
    "where which who will with you your".split()
)
SYSTEM = (
    "You are the reasoning model behind an experimental voice assistant. "
    "Answer in plain spoken English, usually one or two short sentences, no Markdown. "
    "Use the conversation as context; a correction supersedes earlier wording. "
    "Do not assume interrupted assistant speech was heard. You have no tools and cannot "
    "perform external actions. If the latest user message is clearly unfinished, reply "
    "with just LISTEN and wait for the continuation."
)
SENTENCE = re.compile(r"[.!?](?:\s+|$)|[,;:]\s+")


async def sse(response):
    """Consume one JSON data line at a time from an OpenAI-compatible SSE stream."""
    response.raise_for_status()
    async for line in response.content:
        if line.startswith(b"data:"):
            value = line[5:].strip()
            if value == b"[DONE]":
                return
            if value:
                yield json.loads(value)


async def synthesize(text, voice):
    with tempfile.TemporaryDirectory(prefix="dogwalk-voice-") as tmp:
        wav = Path(tmp) / "speech.wav"
        process = await asyncio.create_subprocess_exec(
            "/usr/bin/say", "-v", voice, "-o", str(wav),
            "--file-format=WAVE", "--data-format=LEI16@22050", "--", text,
            stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE,
        )
        try:
            _, error = await process.communicate()
        except asyncio.CancelledError:
            if process.returncode is None:
                with contextlib.suppress(ProcessLookupError):
                    process.kill()
                await process.wait()
            raise
        if process.returncode:
            raise RuntimeError(error.decode().strip() or "macOS say failed")
        return wav.read_bytes()


def read_nrp_key(path):
    """Read NRP_API_KEY from the usual shell export file, or the raw key."""
    if value := os.environ.get("NRP_API_KEY"):
        return value.strip()
    key_file = Path(path).expanduser()
    if not key_file.exists():
        raise SystemExit(f"NRP key not found at {key_file}; set NRP_API_KEY or --text-key-file")
    raw = key_file.read_text()
    for line in raw.splitlines():
        line = line.strip()
        if line.startswith("export "):
            line = line[7:].strip()
        if "=" in line:
            name, value = line.split("=", 1)
            if name.strip() in ("NRP_API_KEY", "OPENAI_API_KEY", "API_KEY"):
                return value.strip().strip("'\"")
    return raw.strip()


class Conversation:
    def __init__(self, socket, http, config, browser_tts, endpoint_mode, policy):
        self.socket = socket
        self.http = http
        self.config = config
        self.browser_tts = browser_tts
        self.endpoint_mode = endpoint_mode
        self.policy = policy
        self.started = time.monotonic()
        self.live_id = uuid.uuid4().hex
        self.audio = asyncio.Queue(maxsize=100)
        self.samples = 0
        self.recent_rms = deque(maxlen=800)
        # Raw microphone packets, kept so the self-speech gate can compare a
        # head frame's audio time against the exact PCM the browser played.
        self.packets = deque(maxlen=120)
        self.words = []
        self.frame = -1
        self.frame_advanced = asyncio.Event()
        self.missing_head = 0
        self.floor = -1
        self.last_voice = None
        self.speaking_frames = 0
        self.complete_frames = 0
        self.barged = False
        self.history = []
        self.generation = 0
        self.answer = None
        self.active = None
        self.playing = False
        self.pending_audio = {}
        self.audio_id = 0
        self.asr_ready = False
        self.playback_intervals = deque(maxlen=60)
        self.playback_open = None
        self.refs = {}
        self.refs4 = {}
        self.self_text = deque(maxlen=40)
        self.self_frames = 0
        self.self_transcripts = 0
        self.endpoint_context = {}
        self.last_echo = None

    async def emit(self, kind, **fields):
        await self.socket.send_json({
            "kind": kind, "ms": round(1000 * (time.monotonic() - self.started)), **fields,
        })

    def now_ms(self):
        return self.samples // 16

    @staticmethod
    def decimate(values):
        usable = len(values) // 4 * 4
        return values[:usable].reshape(-1, 4).mean(axis=1) if usable else values

    def register_reference(self, clip, wav):
        """Decode a macOS say WAV into the 16 kHz timeline the head uses."""
        try:
            with wave.open(io.BytesIO(wav), "rb") as source:
                if source.getnchannels() != 1 or source.getsampwidth() != 2:
                    return
                rate = source.getframerate()
                raw = np.frombuffer(source.readframes(source.getnframes()), dtype="<i2")
            values = raw.astype(np.float32) / 32768
            if rate != 16000 and len(values):
                target = int(len(values) * 16000 / rate)
                values = np.interp(
                    np.arange(target) * rate / 16000,
                    np.arange(len(values)), values,
                ).astype(np.float32)
            self.refs[clip] = values
            self.refs4[clip] = self.decimate(values)
        except (wave.Error, EOFError, ValueError):
            self.refs.pop(clip, None)
            self.refs4.pop(clip, None)

    def mic_window(self, center_ms, span_ms=160):
        low = center_ms - span_ms // 2
        high = center_ms + span_ms // 2
        chosen = [(at, packet) for at, packet in self.packets
                  if at + len(packet) // 16 > low and at < high]
        if not chosen:
            return None
        start = max(low, chosen[0][0])
        end = min(high, chosen[-1][0] + len(chosen[-1][1]) // 16)
        if end - start < 40:
            return None
        window = np.zeros((end - start) * 16, dtype=np.float32)
        for at, packet in chosen:
            left = max(at, start)
            right = min(at + len(packet) // 16, end)
            if right > left:
                window[(left - start) * 16:(right - start) * 16] = \
                    packet[(left - at) * 16:(right - at) * 16]
        return window

    def playback_at(self, audio_ms):
        for interval in reversed(self.playback_intervals):
            end = interval["end"] if interval["end"] is not None else self.now_ms()
            if interval["start"] - 250 <= audio_ms <= end + SELF_TAIL_MS:
                return interval
        return None

    def was_speaking(self, audio_ms):
        for interval in reversed(self.playback_intervals):
            end = interval["end"] if interval["end"] is not None else self.now_ms()
            if interval["start"] - 100 <= audio_ms <= end + 100:
                return True
        return False

    def timeline_reference(self, start_ms, end_ms):
        """Contiguous 16 kHz reference across every reply clip in a span.

        Scoring one playback interval at a time loses the tail of the previous
        clause at a clause boundary: the microphone still hears it while the
        open clip has already moved on, so the correlation collapses and the
        assistant looks like it is being interrupted. Gaps stay silent, so a
        frame with no reply audio underneath it cannot be scored as echo.
        """
        if end_ms - start_ms < 40:
            return None
        window = np.zeros((end_ms - start_ms) * 16, dtype=np.float32)
        copied = 0
        for interval in self.playback_intervals:
            values = self.refs.get(interval["clip"])
            if values is None:
                continue
            clip_start = int(interval["start"])
            clip_end = clip_start + len(values) // 16
            left = max(start_ms, clip_start)
            right = min(end_ms, clip_end)
            if right > left:
                window[(left - start_ms) * 16:(right - start_ms) * 16] = \
                    values[(left - clip_start) * 16:(right - clip_start) * 16]
                copied += right - left
        return window if copied >= 40 else None

    def echo_score(self, audio_ms):
        """Normalised correlation of the microphone with everything just played.

        The reference is the reply audio the browser was asked to play, laid out
        on the same clock as the microphone and spanning a wide search range.
        The score is the best normalised correlation over that range, with its
        lag and loudness ratio, so the caller can tell a real interruption from
        the reply itself. The browser's own echo cancellation should normally
        remove a Web Audio reply, which is why this reads low even while the
        assistant speaks; it exists for the case where cancellation fails, for
        speechSynthesis (no reference available), and for the replay test.
        """
        if not self.refs:
            return None
        mic = self.mic_window(audio_ms)
        if mic is None:
            return None
        mic4 = self.decimate(mic)
        if len(mic4) < 8:
            return None
        mic_norm = float(np.linalg.norm(mic4))
        if mic_norm < 1e-5:
            return None
        half_ms = len(mic4) // 8
        start_ms = audio_ms - SELF_LAG_MS - half_ms
        reference = self.timeline_reference(
            start_ms, audio_ms + SELF_LAG_MS + half_ms + 1)
        if reference is None:
            return None
        ref4 = self.decimate(reference)
        if len(ref4) < len(mic4) + 8:
            return None
        # Every lag at once, then normalise each candidate segment by its own
        # energy, so a loud patch cannot win on amplitude alone.
        scores = np.correlate(ref4, mic4, mode="valid")
        energy = np.concatenate(([0.0], np.cumsum(ref4.astype(np.float64) ** 2)))
        count = len(mic4)
        norms = np.sqrt(np.maximum(energy[count:] - energy[:-count], 1e-12))
        normalised = np.abs(scores) / (mic_norm * norms)
        center = SELF_LAG_MS * 4
        low = max(0, center - SELF_LAG_MS * 4)
        high = min(len(normalised) - 1, center + SELF_LAG_MS * 4)
        if high < low:
            return None
        index = int(low + np.argmax(normalised[low:high + 1]))
        best = float(normalised[index])
        mic_rms = float(mic_norm / math.sqrt(count))
        ref_rms = float(norms[index] / math.sqrt(count))
        ratio = mic_rms / ref_rms if ref_rms > 1e-6 else float("inf")
        return {
            "corr": best,
            "lag_ms": (index - center) / 4,
            "ratio": ratio,
            "mic_rms": mic_rms,
            "ref_rms": ref_rms,
        }

    def open_playback(self, clip):
        self.close_playback()
        interval = {"clip": clip, "start": self.now_ms(), "end": None}
        self.playback_intervals.append(interval)
        self.playback_open = interval
        text = self.pending_audio.get(clip)
        if isinstance(text, str) and text.strip():
            self.self_text.append((self.now_ms(), text.strip()))

    def close_playback(self, clip=None):
        for interval in reversed(self.playback_intervals):
            if interval["end"] is None and (clip is None or interval["clip"] == clip):
                interval["end"] = self.now_ms()
                if self.playback_open is interval:
                    self.playback_open = None
                return interval
        return None

    def last_playback_end(self):
        ends = [interval["end"] for interval in self.playback_intervals
                if interval["end"] is not None]
        return max(ends) if ends else None

    @staticmethod
    def content_tokens(text):
        return [word for word in re.findall(r"[a-z0-9']+", text.lower())
                if word not in STOPWORDS]

    def self_transcript_overlap(self, text, audio_ms):
        heard = self.content_tokens(text)
        if len(heard) < 2:
            return 0.0
        recent = " ".join(
            piece for at, piece in self.self_text
            if audio_ms - at < 30000
        )
        spoken = set(self.content_tokens(recent))
        if not spoken:
            return 0.0
        overlap = sum(1 for word in heard if word in spoken)
        return overlap / len(heard)


    async def upload(self):
        while True:
            yield await self.audio.get()

    async def recognize(self):
        params = dict(model=self.config.asr_model, sample_rate=16000, channels=1,
                      sample_format="s16le", live_id=self.live_id)
        async with self.http.post(
            self.config.asr + "/v1/audio/transcriptions/live", params=params,
            data=self.upload(), headers={"Content-Type": "application/octet-stream",
                                         "Accept": "text/event-stream"},
            timeout=aiohttp.ClientTimeout(total=None, sock_read=15),
        ) as response:
            async for item in sse(response):
                if not self.asr_ready and self.samples >= 16000 * 6:
                    raise RuntimeError("No turn arrays after six seconds of PCM. "
                                       "Check the audio.cpp fork and .vxth configuration.")
                if item.get("type") == "error":
                    raise RuntimeError(str(item))
                for step in item.get("steps", []):
                    await self.step(step)
        raise RuntimeError("Live recognizer closed its stream")

    async def step(self, step):
        frame = step["frame"]
        self.frame = frame
        self.frame_advanced.set()
        text = step.get("text") or ""
        values = step.get("turn")
        if frame == 0 and values is None:
            # The prefill token precedes the first head projection.
            return
        if (not isinstance(values, list) or len(values) != len(HEAD_NAMES)
                or not all(isinstance(value, (float, int)) and math.isfinite(value)
                           and 0 <= value <= 1 for value in values)):
            self.missing_head += 1
            if self.missing_head == 1:
                await self.emit("head_missing", frame=frame, text="Missing or invalid eight-value turn array")
            if self.missing_head >= 4:
                raise RuntimeError("No usable turn head for four consecutive frames. "
                                   "Check the audio.cpp fork and .vxth configuration.")
            return
        self.missing_head = 0
        if not self.asr_ready:
            self.asr_ready = True
            await self.emit("head_ready")
        aligned_ms = (frame + DELAY_FRAMES) * FRAME_MS
        p = dict(zip(HEAD_NAMES, values))
        # Prefer current packets and allow a little alignment tolerance for
        # the encoder's lookahead. Old queued audio must not count as new voice.
        rms = 0
        for packet_ms, packet_rms in reversed(self.recent_rms):
            if packet_ms < aligned_ms - 160:
                break
            if packet_ms <= aligned_ms + 80:
                rms = max(rms, packet_rms)
        speaking = self.was_speaking(aligned_ms)
        echo = self.echo_score(aligned_ms)
        self.last_echo = echo
        self_score = echo["corr"] if echo is not None else None

        # The speaking-state gate. Full duplex keeps the old behaviour. The
        # self-speech policy compares the microphone with the reply PCM; a
        # loud, uncorrelated signal is still allowed to interrupt. Half duplex
        # normally never sees the reply because the upload was zeroed, but the
        # head lags the microphone, so its audio time is checked here too.
        gate = None
        # The head lags the microphone, so a clause tail can still arrive after
        # the browser has closed that clip. A reference inside the search range
        # means reply audio is sounding or just stopped; that is guardable too.
        echoing = speaking or echo is not None
        if echoing and self.policy == "half-duplex":
            gate = "half-duplex"
        elif echoing and self.policy == "self-speech":
            if self.browser_tts:
                # No PCM reference from speechSynthesis. Quiet frames are the
                # assistant's own voice; only a much louder voice is barge-in.
                if rms < BROWSER_TTS_LOUD_RMS:
                    gate = "browser-tts-quiet"
            elif echo is not None and (
                    (echo["corr"] >= SELF_CORRELATION
                     and echo["ratio"] <= SELF_LOUDNESS_RATIO)
                    or echo["corr"] >= SELF_STRONG_CORRELATION
                    or echo["ratio"] < SELF_RATIO_FLOOR):
                gate = "self-echo"
        gated = gate is not None
        if gated:
            self.self_frames += 1
            self.speaking_frames = 0
            self.complete_frames = 0
        if not gated and frame > self.floor and text:
            self.words.append((frame, text))

        await self.emit(
            "head", audio_ms=aligned_ms, p=p, text="" if gated else text,
            pcm_rms=round(rms), speaking=speaking, policy=self.policy,
            self_score=None if self_score is None else round(self_score, 2),
            echo_lag_ms=None if echo is None else round(echo["lag_ms"], 1),
            echo_ratio=None if echo is None else round(echo["ratio"], 2),
            gate=gate,
        )
        if gated:
            return

        voiced = rms >= MIN_VOICED_RMS
        barge_voiced = rms >= (BARGE_IN_RMS if self.policy == "self-speech" else MIN_VOICED_RMS)
        if p["speaking"] >= 0.5:
            if voiced:
                self.last_voice = aligned_ms
            if barge_voiced:
                self.speaking_frames += 1
            else:
                self.speaking_frames = 0
            if not self.barged and self.active is not None and self.speaking_frames >= 3:
                await self.interrupt(aligned_ms, rms)
                self.barged = True
            if voiced:
                self.complete_frames = 0
                return

        self.speaking_frames = 0
        fire = p["complete"] + (0 if speaking else p["backchannel"])
        # A single confident frame can occur in the middle of a word. Require
        # a short stable, quiet endpoint before committing the peek boundary.
        quiet = rms < ENDPOINT_RMS
        self.complete_frames = self.complete_frames + 1 if quiet and fire >= 0.90 else 0
        why = None
        if self.complete_frames >= 2:
            why = "turn head"
        elif (quiet and self.endpoint_mode == "head-with-fallback" and self.last_voice is not None
              and aligned_ms - self.last_voice >= 1040):
            why = "silence fallback"
        armed = any(any(character.isalnum() for character in piece) for _, piece in self.words)
        if why and armed and self.active is None:
            self.generation += 1
            self.active = self.generation
            self.barged = False
            utterance_ms = aligned_ms - self.last_voice if self.last_voice is not None else None
            last_end = self.last_playback_end()
            gap_ms = 0 if speaking else (
                aligned_ms - last_end if last_end is not None else None)
            self.last_voice = None
            self.endpoint_context = {
                "audio_ms": aligned_ms,
                "was_speaking": speaking,
                "gap_ms": gap_ms,
                "reason": why,
                "self_score": None if self_score is None else round(self_score, 2),
                "self_frames": self.self_frames,
                "policy": self.policy,
            }
            self.self_frames = 0
            await self.emit("endpoint", generation=self.active,
                            utterance_ms=utterance_ms, **self.endpoint_context)
            self.answer = asyncio.create_task(self.respond(self.active, frame))

    async def interrupt(self, audio_ms, rms=0):
        generation = self.active
        answer = self.answer
        self.active = self.answer = None
        self.playing = False
        self.pending_audio.clear()
        self.close_playback()
        if answer:
            answer.cancel()
        echo = self.last_echo or {}
        await self.emit(
            "interrupted", generation=generation, audio_ms=audio_ms,
            policy=self.policy, was_speaking=self.was_speaking(audio_ms),
            trigger_rms=round(rms),
            self_score=None if not echo else round(echo["corr"], 2),
            self_frames=self.self_frames,
        )
        self.self_frames = 0
        await self.emit("tts_cancel", generation=generation)
        if answer:
            await asyncio.gather(answer, return_exceptions=True)

    async def transcript(self, frame):
        # Pause only the response coroutine during peek: the live stream keeps
        # accepting audio and the head can veto this response with a barge-in.
        cutoff = frame + DELAY_FRAMES
        peek_steps = []
        try:
            async with self.http.post(
                self.config.asr + "/v1/audio/transcriptions/live/peek",
                params=dict(live_id=self.live_id, frames=self.config.peek_frames),
                timeout=aiohttp.ClientTimeout(total=2),
            ) as response:
                response.raise_for_status()
                peek = await response.json()
            if peek.get("type") != "transcript.peek_steps":
                raise ValueError(str(peek.get("error", "unexpected peek response")))
            peek_steps = peek["steps"]
            await self.emit("peek", generation=self.active, compute_ms=peek.get("ms"),
                            frames=len(peek_steps))
        except (aiohttp.ClientError, TimeoutError, KeyError, ValueError) as error:
            await self.emit("peek_failed", generation=self.active, text=str(error) or type(error).__name__)

        # Missing peek frames can be read from the normal delayed stream.
        # Commit the same cutoff either way, so suffix words cannot re-arm
        # the next turn. Never mix a second copy of a live frame into the text.
        peek_frames = {step["frame"] for step in peek_steps}
        try:
            async with asyncio.timeout(2):
                while any(index not in peek_frames for index in range(self.frame + 1, cutoff + 1)):
                    self.frame_advanced.clear()
                    await self.frame_advanced.wait()
        except TimeoutError:
            self.consume_through(cutoff)
            raise RuntimeError("Recognizer stalled while finalizing the transcript. Please repeat.")
        words = {index: text for index, text in self.words if index <= cutoff}
        for step in peek_steps:
            if self.floor < step["frame"] <= cutoff and step.get("text"):
                words.setdefault(step["frame"], step["text"])
        text = "".join(words[index] for index in sorted(words)).strip()
        self.consume_through(cutoff)
        if not text:
            raise RuntimeError("No words at the detected endpoint")
        return text

    def consume_through(self, cutoff):
        self.words = [(index, word) for index, word in self.words if index > cutoff]
        self.floor = cutoff

    def remember(self, role, text):
        if self.history and self.history[-1]["role"] == role:
            self.history[-1]["content"] += "\n" + text
        else:
            self.history.append({"role": role, "content": text})
        if len(self.history) > 20:
            self.history = self.history[-20:]

    async def respond(self, generation, frame):
        try:
            text = await self.transcript(frame)
            context = self.endpoint_context
            overlap = self.self_transcript_overlap(
                text, context.get("audio_ms", self.now_ms()))
            await self.emit("transcript", text=text, generation=generation,
                            self_overlap=round(overlap, 2),
                            self_text_chars=sum(len(piece) for _, piece in self.self_text),
                            **context)
            near_playback = context.get("was_speaking") or (
                context.get("gap_ms") is not None
                and context["gap_ms"] <= SELF_ECHO_GRACE_MS) or (
                overlap >= 0.75
                and any(context.get("audio_ms", self.now_ms()) - at < 30000
                        for at, _ in self.self_text))
            question = re.search(
                r"\b(what|who|where|when|why|how|is|are|do|does|did|can|could|would|will|should)\b",
                text.lower()) is not None
            if (self.policy == "self-speech" and near_playback and not question
                    and overlap >= 0.75):
                self.self_transcripts += 1
                await self.emit("self_transcript_ignored", text=text,
                                generation=generation, overlap=round(overlap, 2),
                                **context)
                # Keep the reply playing if it is still sounding; only the
                # transcription is discarded. The finally block clears the
                # active turn when no audio remains.
                return
            self.remember("user", text)
            await self.emit("delegated", generation=generation,
                            model=self.config.text_model, messages=len(self.history))
            sentences = asyncio.Queue()
            async with asyncio.TaskGroup() as tasks:
                tasks.create_task(self.generate(generation, sentences))
                tasks.create_task(self.speak(generation, sentences))
            await self.emit("generation_done", generation=generation)
        except ExceptionGroup as errors:
            await self.reply_error(generation, errors.exceptions[0])
        except Exception as error:
            await self.reply_error(generation, error)
        finally:
            if self.active == generation:
                self.answer = None
                if not self.pending_audio:
                    self.active = None


    async def reply_error(self, generation, error):
        if self.active == generation:
            await self.emit("error", text=str(error), generation=generation)
            self.pending_audio.clear()
            self.playing = False

    async def generate(self, generation, sentences):
        body = dict(model=self.config.text_model,
                    messages=[{"role": "system", "content": SYSTEM}, *self.history],
                    stream=True, max_tokens=180, temperature=0.25,
                    reasoning_effort="none")
        headers = {"Authorization": f"Bearer {self.config.text_key}"}
        buffer = ""
        first = True
        async with self.http.post(
            self.config.text.rstrip("/") + "/chat/completions", json=body, headers=headers,
            timeout=aiohttp.ClientTimeout(total=90),
        ) as response:
            async for item in sse(response):
                choices = item.get("choices", [])
                if not choices:
                    continue
                delta = choices[0]["delta"].get("content")
                if not delta:
                    continue
                if first:
                    await self.emit("first_token", generation=generation)
                    first = False
                buffer += delta
                # Start TTS at the first usable clause, while the model keeps
                # streaming the rest. Hold very short fragments as one clause.
                for match in SENTENCE.finditer(buffer):
                    if match.end() >= 22 and not buffer.strip().upper().startswith("LISTEN"):
                        await sentences.put(buffer[:match.end()].strip())
                        buffer = buffer[match.end():]
                        break
        if buffer.strip().upper().rstrip(".! ") == "LISTEN":
            await self.emit("listen", generation=generation)
        elif buffer.strip():
            await sentences.put(buffer.strip())
        await sentences.put(None)

    async def speak(self, generation, sentences):
        while (text := await sentences.get()) is not None:
            self.audio_id += 1
            clip = self.audio_id
            if self.browser_tts:
                self.pending_audio[clip] = text
                await self.emit("speech_clause", clip=clip, generation=generation, text=text)
                continue
            await self.emit("tts_start", text=text, generation=generation)
            wav = await synthesize(text, self.config.voice)
            self.register_reference(clip, wav)
            self.pending_audio[clip] = text
            await self.emit("audio_ready", clip=clip, generation=generation,
                            bytes=len(wav), text=text)
            await self.socket.send_bytes(struct.pack("!II", generation, clip) + wav)

    async def receive(self):
        async for message in self.socket:
            if message.type == aiohttp.WSMsgType.BINARY:
                if not 0 < len(message.data) <= 2560 or len(message.data) % 2:
                    raise ValueError("Expected ≤80 ms of mono PCM16 at 16 kHz")
                samples = np.frombuffer(message.data, dtype="<i2")
                self.samples += len(samples)
                clock = self.samples // 16
                # Half duplex: the recognizer gets digital silence while the
                # reply is sounding. The browser still sends PCM so playback
                # state and traces stay in one clock.
                if self.policy == "half-duplex" and self.playing:
                    samples = np.zeros_like(samples)
                    delivered = samples.tobytes()
                else:
                    delivered = message.data
                rms = math.sqrt(float(np.mean(samples.astype(np.float64) ** 2)))
                self.recent_rms.append((clock, rms))
                self.packets.append((clock, samples.astype(np.float32) / 32768))
                self.audio.put_nowait(delivered)
            elif message.type == aiohttp.WSMsgType.TEXT:
                event = message.json()
                clip = event.get("clip")
                if event["kind"] == "policy":
                    policy = event.get("policy")
                    if policy in POLICIES:
                        self.policy = policy
                        await self.emit("policy", policy=policy)
                    continue
                if event["kind"] == "stop_reply":
                    if self.active is not None:
                        await self.interrupt(self.now_ms())
                    continue
                if clip not in self.pending_audio:
                    continue
                if event["kind"] == "playback_start":
                    self.playing = True
                    self.open_playback(clip)
                    await self.emit("playback_start", clip=clip, generation=self.active,
                                    policy=self.policy, was_speaking=True)
                elif event["kind"] == "playback_end":
                    self.remember("assistant", self.pending_audio.pop(clip))
                    self.close_playback(clip)
                    self.playing = bool(self.pending_audio)
                    await self.emit("playback_end", clip=clip, generation=self.active,
                                    policy=self.policy, was_speaking=False)
                    if not self.pending_audio and not self.answer:
                        self.active = None



async def browser_socket(request):
    config = request.app["config"]
    if request.headers.get("Origin") not in {
        f"http://127.0.0.1:{config.port}", f"http://localhost:{config.port}",
    }:
        raise web.HTTPForbidden(text="Open the loopback prototype page first.")
    if request.app["running"]:
        raise web.HTTPConflict(text="Close the other voice tab first.")
    request.app["running"].append(True)
    try:
        socket = web.WebSocketResponse(heartbeat=15, max_msg_size=4096)
        await socket.prepare(request)
        async with aiohttp.ClientSession() as http:
            browser_tts = request.query.get("tts") == "browser"
            endpoint_mode = request.query.get("endpoint", "head-with-fallback")
            policy = request.query.get("policy", config.policy)
            if endpoint_mode not in ("head-only", "head-with-fallback"):
                await socket.close(code=1008, message=b"Unknown endpoint mode")
                return socket
            if policy not in POLICIES:
                await socket.close(code=1008, message=b"Unknown speaking policy")
                return socket
            call = Conversation(socket, http, config, browser_tts, endpoint_mode, policy)
            await call.emit("connected", asr=config.asr_model, model=config.text_model,
                            text_backend=config.text_backend,
                            voice="browser speechSynthesis" if browser_tts else f"macOS say: {config.voice} via Web Audio",
                            endpoint_mode=endpoint_mode, peek_frames=config.peek_frames,
                            policy=policy, tts="browser" if browser_tts else "pcm")
            tasks = [asyncio.create_task(call.recognize()), asyncio.create_task(call.receive())]
            try:
                done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                for task in done:
                    task.result()
            except Exception as error:
                await call.emit("error", text=f"{type(error).__name__}: {error}")
            finally:
                if call.answer:
                    tasks.append(call.answer)
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
                await socket.close()
        return socket
    finally:
        request.app["running"].pop()


def page(filename):
    async def serve(request):
        return web.FileResponse(HERE / filename)
    return serve


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--port", default=8772, type=int)
    cli.add_argument("--asr", default="http://127.0.0.1:8090")
    cli.add_argument("--asr-model", default="voxtral-rt")
    cli.add_argument("--peek-frames", default=8, choices=range(6, 13), type=int)
    cli.add_argument("--text", default="https://ellm.nrp-nautilus.io/v1",
                     help="NRP OpenAI-compatible base URL; no local model backend")
    cli.add_argument("--text-model", default="deepseek-v4-flash")
    cli.add_argument("--text-key-file", default="~/.tokens/nrp-api",
                     help="file containing NRP_API_KEY, as a raw key or shell export")
    cli.add_argument("--voice", default="Samantha")
    cli.add_argument("--policy", default="full-duplex", choices=POLICIES,
                     help="server default when the page does not send one")
    config = cli.parse_args()
    if not config.text.rstrip("/").startswith("https://ellm.nrp-nautilus.io"):
        raise SystemExit("This prototype uses NRP inference only; "
                         "--text must point at ellm.nrp-nautilus.io")
    config.text_backend = "NRP"
    config.text_key = read_nrp_key(config.text_key_file)
    app = web.Application()
    app["config"] = config
    app["running"] = []
    app.add_routes([web.get("/", page("index.html")), web.get("/pcm.js", page("pcm.js")),
                    web.get("/voice", browser_socket)])
    web.run_app(app, host="127.0.0.1", port=config.port)
