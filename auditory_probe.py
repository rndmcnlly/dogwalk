# /// script
# requires-python = ">=3.12"
# dependencies = ["httpx", "python-dotenv", "websockets"]
# ///
"""Paid GPT-6.3 Astra listening experiments, no live calls or uploaded files.

uv run --script auditory_probe.py PRIVATE_DIR prepare
uv run --script auditory_probe.py PRIVATE_DIR codecs --budget 5
uv run --script auditory_probe.py PRIVATE_DIR long pcm8 60 --budget 5
uv run --script auditory_probe.py PRIVATE_DIR turns opus24 15 23 --extra 18 --budget 5
uv run --script auditory_probe.py PRIVATE_DIR compare opus24 22 --budget 5

Use one private directory per experiment, one process at a time. Budget is cumulative
in that directory. Unknown usage reserves the full estimate. No automatic retries.
Needs macOS say, ffmpeg with libopus, and OPENAI_API_KEY in .env for paid runs.
"""
import argparse
import base64
import json
import random
import subprocess
import time
from pathlib import Path

import httpx
from dotenv import dotenv_values
from websockets.sync.client import connect

MODEL = "gpt-6.3-astra"
FORMATS = ["pcm24", "pcm16", "pcm8", "mulaw", "opus24", "opus12"]
PCM = ["-f", "s16le", "-ar", "24000", "-ac", "1"]
SECOND = 48000
LIMIT = 180
SHORT = """Audit this telephone recording against the draft. Correct wrong words,
flag masking, locate speaker changes by phrase, identify prominent background
sounds and the number and relative pitches of any beeps. Only audible evidence.
At most 85 words. Draft: """
LONG = """These consecutive phone recordings form one timeline. Frequent routine
status reports are filler. Scan the entire history. Identify distinctive animal
sounds near the beginning and near the end in order, report any unusual spoken
code words and the count and relative pitch order of each short beep pattern.
Do not infer events from earlier answers. Say uncertain where appropriate. Max 80 words."""


def ff(data, *args):
    return subprocess.check_output(["ffmpeg", "-v", "error", *args, "-"], input=data)


def voice(root, key, words, speaker="Samantha"):
    path = root / (key + ".aiff")
    subprocess.run(["say", "-v", speaker, "-r", "165", "-o", path, words], check=True)
    raw = ff(None, "-i", str(path), "-af", "highpass=f=300,lowpass=f=3400",
             "-ar", "8000", "-f", "mulaw")
    return ff(raw, "-f", "mulaw", "-ar", "8000", "-i", "-", *PCM)


def prepare(root):
    # ESC-50, ESC-10 subset, https://github.com/karolpiczak/ESC-50
    for name, source in [("dog", "1-100032-A-0"), ("rooster", "1-26806-A-1")]:
        r = httpx.get(f"https://raw.githubusercontent.com/karolpiczak/ESC-50/master/audio/{source}.wav")
        r.raise_for_status()
        (root / (name + ".raw")).write_bytes(ff(r.content, "-i", "-", *PCM))
    phrases = ["Open the blue folder.", "Move the red file.", "Leave the others alone."]
    a, b, c = [voice(root, str(i), s, "Alex" if i == 1 else "Samantha")
               for i, s in enumerate(phrases)]
    report = voice(root, "report", "The station is open. We will check the schedule again shortly.")
    (root / "filler.raw").write_bytes(report.ljust(8 * SECOND, b"\0"))
    for key in ("cobalt", "marigold"):
        (root / (key + ".raw")).write_bytes(voice(root, key, f"The code word is {key}."))
    for i, (name, tones) in enumerate([("dog", [600, 1200, 600]), ("rooster", [1000, 1000, 500, 500])]):
        # Mix animal over the first sentence. The last sentence repeats under a noise swell.
        beep = b"".join(ff(None, "-f", "lavfi", "-i", f"sine=f={f}:d=0.25", *PCM)
                        + bytes(SECOND // 5) for f in tones)
        (root / f"beep{i}.raw").write_bytes(beep)
        first = ff(a, *PCM, "-i", "-", *PCM, "-i", str(root / (name + ".raw")),
                   "-filter_complex", "amix=inputs=2:duration=longest:weights='1 0.7'", *PCM)
        noise = ff(c, *PCM, "-i", "-", "-f", "lavfi", "-i",
                   "anoisesrc=color=white:amplitude=0.65:seed=20:d=2",
                   "-filter_complex", "[1:a]afade=in:d=0.6,afade=out:st=1.4:d=0.6[n];[0:a][n]amix", *PCM)
        clip = first + b + c + beep + noise
        (root / f"short{i}.raw").write_bytes(clip)
        draft = " ".join(phrases + [phrases[-1]]).replace("red", "green")
        (root / f"short{i}.txt").write_text(draft)
    (root / "truth.txt").write_text(
        "Short 0/1: Samantha, Alex (red not green), Samantha, beeps, Samantha under white noise. "
        "0 dog and low-high-low; 1 rooster and high-high-low-low.\n"
        "Long: dog at 8s, cobalt at 18s, low-high-low at 30s. "
        "Final 40s: marigold, high-high-low-low, rooster. Intermediate turns have only first set.\n")


def timeline(root, start, end, final):
    filler = (root / "filler.raw").read_bytes()
    size = (end - start) * SECOND
    raw = bytearray((filler * (size // len(filler) + 1))[:size])
    events = [(8, "dog"), (18, "cobalt"), (30, "beep0"),
              (final - 40, "marigold"), (final - 24, "beep1"), (final - 12, "rooster")]
    for t, key in events:
        if start <= t < end:
            item = (root / (key + ".raw")).read_bytes()
            pos = (t - start) * SECOND
            raw[pos:pos+len(item)] = item
    return raw


def comparison(root, trial, final):
    # Different words for each voice, identical utterances across conditions.
    # Cross voice recurrence with melody recurrence; always use the same filler voice.
    for t in range(0, final, 600):
        raw = timeline(root, t, min(final, t + 600), final)
        for at, speaker, phrase, notes in [
            (40, "Alex", "Please bring the map when you come over.", [440, 523, 659, 587, 440, 494]),
            (final - 65, "Alex" if trial < 2 else "Daniel", "I can meet you by the station.",
             [440, 523, 659, 587, 440, 494] if trial % 2 == 0 else [659, 523, 440, 494, 659, 587]),
        ]:
            if t <= at < t + 600:
                speech = voice(root, "guest", phrase, speaker)
                music = b"".join(ff(None, "-f", "lavfi", "-i", f"sine=f={f}:d=0.46",
                                     *PCM) + bytes(4320) for f in notes)
                item = speech + bytes(12000) + music
                pos = (at - t) * SECOND
                raw[pos:pos+len(item)] = item
        yield raw


def encode(raw, codec):
    # Use the same telephone channel for all formats.
    wire = ff(raw, *PCM, "-i", "-", "-af", "highpass=f=300,lowpass=f=3400",
              "-ar", "8000", "-f", "mulaw")
    source = ["-f", "mulaw", "-ar", "8000", "-i", "-"]
    item = {"type": "input_audio"}
    if codec.startswith("pcm"):
        rate = int(codec[3:]) * 1000
        mime = "audio/pcm"
        item["format"] = {"type": mime, "sample_rate": rate}
        data = ff(wire, *source, "-ar", str(rate), "-f", "s16le")
    elif codec == "mulaw":
        mime = "audio/wav"
        data = ff(wire, *source, "-c:a", "copy", "-f", "wav")
        # ffmpeg can't seek back to finalize the WAV lengths on a pipe.
        offset = data.index(b"data") + 4
        data = (data[:4] + (len(data)-8).to_bytes(4, "little") + data[8:offset]
                + len(wire).to_bytes(4, "little") + data[offset+4:])
    else:
        mime = "audio/ogg"
        data = ff(wire, *source, "-c:a", "libopus", "-b:a", codec[4:]+"k", "-f", "ogg")
    item["audio_url"] = f"data:{mime};base64," + base64.b64encode(data).decode()
    return item


def price(usage):
    detail = usage["input_tokens_details"]
    return (8 * usage["input_tokens"] + 2 * detail.get("cache_write_tokens", 0)
            - 7.6 * detail.get("cached_tokens", 0) + 40 * usage["output_tokens"]) / 1e6


def request(args, client, name, chunks, codec, prompt, minutes, previous=None):
    ledger = args.root / "runs.jsonl"
    rows = [json.loads(line) for line in ledger.read_text().splitlines()] if ledger.exists() else []
    costs = {row["name"]: row["cost"] for row in rows}
    if name in costs:
        raise SystemExit(f"Already attempted {name}; use a fresh --label for a deliberate repeat.")
    reserve = .015 * minutes + .014
    if sum(costs.values()) + reserve > args.budget:
        raise SystemExit(f"Budget stop: ${sum(costs.values()):.4f} committed, need ${reserve:.4f}")
    content = [{"type": "input_text", "text": prompt}] + [encode(c, codec) for c in chunks]
    body = {"model": MODEL, "store": False, "service_tier": "default", "reasoning": {"effort": "low"},
            "max_output_tokens": LIMIT, "input": [{"role": "user", "content": content}]}
    if previous:
        body["previous_response_id"] = previous
    row = {"name": name, "minutes": minutes, "cost": reserve, "status": "reserved", "codec": codec,
           "bytes": sum(len(c["audio_url"]) for c in content[1:])}

    def save():
        with ledger.open("a") as f:
            print(json.dumps(row), file=f)
        print(name, row["status"], row.get("elapsed"), row.get("answer", ""), flush=True)

    save()
    start = time.monotonic()
    if args.mode == "turns":
        client.send(json.dumps({"type": "response.create", **body}))
        events = (json.loads(client.recv(timeout=240)) for _ in range(10000))
    else:
        stream = client.send(client.build_request("POST", "https://api.openai.com/v1/responses",
                                                  json={**body, "stream": True}), stream=True)
        if stream.status_code != 200:
            msg = stream.read().decode()[:300]
            row.update(status=stream.status_code, answer=msg, elapsed=round(time.monotonic()-start, 3))
            if stream.status_code in (400, 413, 422):
                row["cost"] = 0
            save()
            return None
        events = (json.loads(s[6:]) for s in stream.iter_lines() if s.startswith("data: {"))
    try:
        for event in events:
            elapsed = round(time.monotonic()-start, 3)
            if event["type"] == "response.output_text.delta":
                row.setdefault("first", elapsed)
            if event["type"] == "error":
                row.update(status="error", elapsed=elapsed, answer=str(event.get("error", event))[:300])
                if event.get("error", event).get("code") == "audio_too_large" and "first" not in row:
                    row["cost"] = 0
                save()
                return None
            if event["type"] in ("response.completed", "response.incomplete", "response.failed"):
                result = event["response"]
                (args.root / (name+".json")).write_text(json.dumps(result))
                answer = "".join(i.get("text", "") for o in result["output"] for i in o.get("content", []))
                row.update(status=result["status"], elapsed=elapsed, answer=answer or str(result.get("error")))
                if result.get("usage"):
                    row.update(cost=price(result["usage"]), usage=result["usage"])
                save()
                return result["id"] if result["status"] == "completed" else None
        raise RuntimeError("Stream ended without a terminal response")
    finally:
        if args.mode != "turns":
            stream.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("mode", choices=["prepare", "codecs", "long", "turns", "compare"])
    parser.add_argument("codec", choices=FORMATS, nargs="?")
    parser.add_argument("minutes", nargs="*", type=int)
    parser.add_argument("--budget", type=float, default=0)
    parser.add_argument("--extra", type=int, default=0, help="Seconds to add to final endpoint")
    parser.add_argument("--label", default="a")
    args = parser.parse_args()
    root = args.root
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    if args.mode == "prepare":
        return prepare(root)
    if not 0 < args.budget <= 5 or not args.label.isalnum():
        parser.error("Use --budget USD (maximum 5) and an alphanumeric label.")
    headers = {"Authorization": "Bearer " + dotenv_values(".env")["OPENAI_API_KEY"]}
    if args.mode == "codecs":
        with httpx.Client(headers=headers, timeout=240) as client:
            for i in range(2):
                raw = (root / f"short{i}.raw").read_bytes()
                prompt = SHORT + (root / f"short{i}.txt").read_text()
                codecs = [args.codec] if args.codec else FORMATS.copy()
                random.Random(42+i).shuffle(codecs)
                for codec in codecs:
                    request(args, client, f"{args.label}-{codec}-{i}", [raw], codec, prompt,
                            len(raw)/SECOND/60)
        return
    if not args.codec or not args.minutes or not 1 <= min(args.minutes) <= max(args.minutes) <= 60:
        parser.error("Specify codec and durations in minutes (1–60).")
    if not 0 <= args.extra < 60 or args.minutes[-1]*60+args.extra > 3600:
        parser.error("Final endpoint must be at most an hour, extra seconds 0–59.")
    if args.mode == "compare":
        if args.minutes != [22] or args.extra:
            parser.error("Comparison fixtures require 22 minutes.")
        prompt = ("Compare the voice saying 'bring the map' near the start with the one saying "
                  "'meet you by the station' near the end. Same or different sounding voice? "
                  "Compare the six tones immediately after each of those lines. Same or different "
                  "pitch sequence? Judge independently. Give brief evidence or say uncertain.")
        with httpx.Client(headers=headers, timeout=240) as client:
            for trial in [2, 1, 3, 0]:
                name = f"{args.label}-compare-{args.codec}-{trial}"
                request(args, client, name, comparison(root, trial, 1320), args.codec, prompt, 22)
        return
    if args.minutes != sorted(set(args.minutes)) or (args.mode == "long" and len(args.minutes) != 1):
        parser.error("Use increasing endpoints for turns, one endpoint for long.")
    ws = args.mode == "turns"
    with (connect("wss://api.openai.com/v1/responses", additional_headers=headers,
                  compression=None, max_size=None) if ws else httpx.Client(headers=headers, timeout=240)) as client:
        start, previous = 0, None
        for minute in args.minutes:
            final = args.minutes[-1]*60 + args.extra
            end = final if minute == args.minutes[-1] else minute*60
            chunks = (timeline(root, t, min(end, t+600), final)
                      for t in range(start, end, 600))
            prompt = LONG if minute == args.minutes[-1] else "Listen and reply only OK. No summary."
            name = f"{args.label}-{args.mode}-{args.codec}-{minute}"
            if end % 60:
                name += f"m{end%60}s"
            previous = request(args, client, name, chunks, args.codec, prompt, end/60, previous)
            if not previous:
                break
            start = end


if __name__ == "__main__":
    main()
