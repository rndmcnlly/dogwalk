#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.12"
# dependencies = ["openai[realtime]>=2", "python-dotenv"]
# ///
"""Probe GPT-Live client delegation with synthetic callers whose speech timing is known.

Each scenario runs in its own Live session on the production Voice Frontend prompt
(bundled from cf_worker/src/voice_session.ts) with the production delegation config.
Caller lines are synthesized with macOS `say`, trimmed to their speech, encoded as
G.711 mu-law at 8 kHz, and streamed in real time as 20 ms frames, silence included,
the way a phone leg would. Every server event is logged with its receipt time on the
same clock as the audio we sent (0 = first frame), so for each delegation we can ask:

- where offset_ms falls against the true end of speech (ground truth, not a transcript);
- how late the covering input transcript arrives after the delegation (the 300 ms grace);
- what the +1500 ms allowance in takeTranscript would pull in from later speech.

Usage: uv run --script delegation_probe.py [--reps N] [--only name,...] [--out DIR]
Reads OPENAI_API_KEY from .env. Costs real GPT-Live minutes: about 20 s per run.
"""

import argparse, asyncio, base64, json, os, re, subprocess, sys, tempfile, time
from pathlib import Path

from dotenv import load_dotenv
from openai import AsyncOpenAI

ROOT = Path(__file__).resolve().parent
FRAME_MS = 20
FRAME_BYTES = 8000 * FRAME_MS // 1000  # mu-law: one byte per sample
SILENCE = b"\xff"  # mu-law zero

# A scenario is caller lines and gaps: str = speak it, int = that many ms of silence.
SCENARIOS = {
    "long_gap": ["Check on Juniper for me.", 42000, "What is Juniper doing now?", 12000],
    "reference": ["Look up the original paper on the chameleon effect and tell me its title.", 12000],
    "note": ["Make a note for my seminar. Compare shadowing with speech accommodation.", 12000],
    "plain": ["Can you start a new session in the dogwalk project and have it fix the failing tests?", 12000],
    "trailing": ["Check on Juniper for me.", 250, "And tell me whether the tests passed this time.", 12000],
    "correction": ["Start a session in the bayleaf project.", 700, "No, sorry, the dogwalk project, not bayleaf.", 12000],
    "long": ["Okay so, I want a new session in dogwalk,", 450, "and it should look at the transcript code in the voice session,", 450,
             "the part that cuts the transcript for a handoff,", 450, "and tell me whether the grace period makes sense.", 12000],
    "chitchat": ["Hi there, how is it going today?", 8000],
    # Progress Beats into a quiet line: does the Voice speak background it was not asked about?
    "idle_beats": ["Have Scout look at the recent commits and suggest what to test.", 45000],
    # Beats whose state changes, then the caller asks: does the Voice answer at once, from the latest beat?
    "ask_after_beats": ["Have Scout look at the parser tests and fix whatever is failing.", 30000,
                        "What's Scout doing right now?", 12000],
}

# Progress Beats for scenarios in BEATS, worded as voice_session.ts words them (beat(), toolDoing()),
# sent BEAT_LEAD_MS after the stand-in's say and BEAT_GAP_MS apart, through --beat-lane.
BEATS = {"idle_beats": [
    'Scout says: "I\'ll read the last dozen commits and the test layout before suggesting anything."',
    "Scout is working with Git.",
    'Scout says: "Most of the recent commits touch the transcript handoff, so I\'ll check which of those paths the existing tests cover."',
    "Scout is reading files.",
    'Scout says: "The pairing changes have no tests at all. I\'ll sketch a short list of cases before writing any."',
    "Scout started changing files: editing files.",
], "ask_after_beats": [
    'Scout says: "I\'ll read the parser tests first to see which ones fail."',
    "Scout is running the tests.",
    'Scout says: "Three tests fail on nested brackets. I\'m done reading; I\'ll change the bracket handling in the parser."',
    "Scout started changing files: editing parser.py.",
]}
# Scenarios whose last caller line asks about the work: an answer reflects the latest beat when it
# matches latest, and mentions an earlier state when it matches stale (both: possibly mixed; read the text).
ASKS = {"ask_after_beats": {"latest": r"edit|chang|modif|updat|writ|parser\.py|the parser\b(?! tests)", "stale": r"read|running|run the|look"}}
BEAT_LEAD_MS, BEAT_GAP_MS = 6000, 5000
QUIET_PREFIX = "Background for later questions, not to be said now:"


def frontend() -> dict:
    """The production Voice Frontend instructions and voice, via esbuild (no Worker runtime needed)."""
    with tempfile.TemporaryDirectory() as tmp:
        entry, bundle = Path(tmp, "emit.ts"), Path(tmp, "emit.mjs")
        src = ROOT / "cf_worker" / "src"
        entry.write_text(
            f'import {{ FRONTEND_INSTRUCTIONS, VOICE }} from "{src}/voice_session";\n'
            'process.stdout.write(JSON.stringify({ instructions: FRONTEND_INSTRUCTIONS, voice: VOICE }));\n')
        subprocess.run(["npx", "--yes", "esbuild", str(entry), "--bundle", "--platform=node", "--format=esm",
                        "--loader:.md=text", "--loader:.pcm=binary", "--loader:.wasm=binary", "--loader:.bin=binary",
                        "--external:cloudflare:*", f"--outfile={bundle}", "--log-level=error"],
                       check=True, cwd=ROOT / "cf_worker")
        return json.loads(subprocess.run(["node", str(bundle)], check=True, capture_output=True).stdout)


def speak(text: str, voice: str, cache: Path) -> bytes:
    """mu-law 8 kHz speech for text, with leading and trailing silence trimmed so its edges are the truth."""
    out = cache / f"{voice}-{abs(hash(text)):x}.ulaw"
    if not out.exists():
        aiff = out.with_suffix(".aiff")
        subprocess.run(["say", "-v", voice, "-o", str(aiff), text], check=True)
        trim = "silenceremove=start_periods=1:start_threshold=-45dB"
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", str(aiff),
                        "-af", f"{trim},areverse,{trim},areverse,highpass=f=300,lowpass=f=3400",
                        "-ar", "8000", "-ac", "1", "-f", "mulaw", str(out)], check=True)
    return out.read_bytes()


def build(script: list, voice: str, cache: Path) -> tuple[bytes, list[dict]]:
    """The whole caller track (with 1 s lead-in) and the ground-truth span of each line."""
    track, lines = bytearray(SILENCE * 8000), []
    for part in script:
        if isinstance(part, int):
            track += SILENCE * (8 * part)
        else:
            audio = speak(part, voice, cache)
            start = len(track) // 8
            track += audio
            lines.append({"text": part, "start_ms": start, "end_ms": len(track) // 8})
    track += SILENCE * (FRAME_BYTES - len(track) % FRAME_BYTES)
    return bytes(track), lines


async def run(client: AsyncOpenAI, name: str, rep: int, fe: dict, args, cache: Path) -> dict:
    track, lines = build(SCENARIOS[name], args.caller_voice, cache)
    events, t0 = [], None
    now = lambda: round((time.monotonic() - t0) * 1000) if t0 else None
    session = {
        "model": args.model, "instructions": fe["instructions"],
        "audio": {"format": {"type": "audio/pcmu", "rate": 8000}, "output": {"voice": fe["voice"]}},
        "delegation": {"type": "client", "acknowledgement_delay_ms": args.ack_ms},
    }
    async with client.live.connect() as conn:
        await conn.session.start(session=session, event_id="start")
        started = asyncio.Event()
        replies: list[asyncio.Task] = []

        async def reply(delegation_id: str):
            if name in ASKS and replies[0] is not asyncio.current_task():
                return  # leave a delegated question unanswered, so whatever the Voice says is its own
            # Stand-in for the Orchestrator: a brief at once, a say after --reply-ms.
            await conn.session.thinking.append(delegation_id=delegation_id, content="Working on it; nothing has started yet.")
            await asyncio.sleep(args.reply_ms / 1000)
            content = {
                "reference": "The 1999 paper by Chartrand and Bargh is called The Chameleon Effect: The Perception-Behavior Link and Social Interaction.",
                "note": "Saved the seminar note about comparing shadowing with speech accommodation.",
            }.get(name, "Tell the caller that's handled and nothing else needs their attention.")
            await conn.session.commentary.append(delegation_id=delegation_id, content=content)
            if replies[0] is not asyncio.current_task() or args.beat_lane == "none":
                return  # one beat stream per session, from the first delegation
            for i, text in enumerate(BEATS.get(name, [])):
                await asyncio.sleep((BEAT_LEAD_MS if i == 0 else BEAT_GAP_MS) / 1000)
                # As production sends them: unattached to any delegation (delegation_id null).
                content = f"Following Scout: {text}"
                if args.beat_lane == "thinking-quiet":
                    content = f"{QUIET_PREFIX} {content}"
                # A beat counts only once the provider acknowledges its event_id (beats() joins them).
                event_id = f"beat-{i}"
                events.append({"recv_ms": now(), "type": "probe.beat.sent", "index": i, "variant": args.beat_lane,
                               "event_id": event_id, "text": content})
                lane = conn.session.instructions if args.beat_lane == "instructions" else conn.session.thinking
                try:
                    await lane.append(delegation_id=None, content=content, event_id=event_id)
                except Exception as exc:
                    events.append({"recv_ms": now(), "type": "probe.beat.failed", "event_id": event_id, "error": str(exc)[:200]})

        async def stream():
            nonlocal t0
            await started.wait()
            t0 = time.monotonic()
            for i in range(0, len(track), FRAME_BYTES):
                await asyncio.sleep(max(0, t0 + (i // FRAME_BYTES) * FRAME_MS / 1000 - time.monotonic()))
                await conn.session.input_audio.append(audio=base64.b64encode(track[i:i + FRAME_BYTES]).decode())
            events.append({"recv_ms": now(), "type": "probe.audio.done"})
            await asyncio.sleep(0.5)
            await conn.session.close()

        sender = asyncio.create_task(stream())
        async for event in conn:
            data = event.model_dump(exclude_none=True)
            kind = data.get("type")
            if kind == "session.started":
                started.set()
            if kind == "session.output_audio.delta":
                data = {"type": kind, "bytes": len(base64.b64decode(data.get("delta", "")))}
            data["recv_ms"] = now()
            events.append(data)
            if kind == "session.delegation.created" and (data.get("delegation") or {}).get("target") == "client":
                replies.append(asyncio.create_task(reply(data["delegation"]["id"])))
            if kind == "error":
                print(f"  error: {json.dumps(data)[:300]}", file=sys.stderr)
            if kind == "session.closed":
                break
        sender.cancel()
        for task in replies:
            task.cancel()
    result = {"scenario": name, "rep": rep, "beat_lane": args.beat_lane, "lines": lines, "events": events}
    path = args.out / f"{name}-{rep}.json"
    path.write_text(json.dumps(result, indent=1))
    return result


def analyze(result: dict) -> list[dict]:
    """One row per delegation, joining it to ground truth and to transcript arrival."""
    ev, lines = result["events"], result["lines"]
    inputs = [e for e in ev if e["type"] == "session.input_transcript.delta"]
    rows = []
    for d in (e for e in ev if e["type"] == "session.delegation.created"):
        off, recv = d.get("offset_ms"), d["recv_ms"]
        said = [l for l in lines if l["start_ms"] <= (off if off is not None else recv)]
        line = said[-1] if said else None
        covering = [e for e in inputs if off is not None and e.get("start_ms", 0) <= off + 1500]
        before = [e for e in covering if e.get("start_ms", 0) <= off]
        beyond = [e for e in covering if e.get("start_ms", 0) > off]
        speech_end = line["end_ms"] if line else None
        later = [l for l in lines if l["start_ms"] > off] if off is not None else []
        rows.append({
            "scenario": result["scenario"], "rep": result["rep"], "id": d["delegation"]["id"][-6:],
            "line": line["text"][:40] if line else None,
            "offset_ms": off, "recv_ms": recv,
            # Positive: the delegation's offset falls after the true end of the line; negative: mid-line.
            "offset_minus_speech_end": off - speech_end if off is not None and speech_end is not None else None,
            "recv_minus_speech_end": recv - speech_end if speech_end is not None else None,
            "recv_minus_offset": recv - off if off is not None else None,
            # Positive: transcript up to the offset was still arriving after the delegation.
            "transcript_late_ms": max(e["recv_ms"] for e in before) - recv if before else None,
            "slack_late_ms": max(e["recv_ms"] for e in covering) - recv if covering else None,
            "slack_pulls_later_line": bool(beyond and later and any(e.get("start_ms", 0) >= later[0]["start_ms"] - 200 for e in beyond)),
            "first_voice_after_ms": next((e["recv_ms"] - recv for e in ev if e["type"] == "session.output_transcript.delta" and e["recv_ms"] >= recv), None),
        })
    if not rows:
        rows.append({"scenario": result["scenario"], "rep": result["rep"], "id": None, "line": "(no delegation)"})
    return rows


def beats(result: dict, window_ms: int = 3000) -> list[dict]:
    """One row per Progress Beat sent: did Voice speech arrive within window_ms, and what did it say before the next beat?

    The Voice often narrates several beats as one continuous run of speech, so a beat counts as
    spoken on any output transcript within the window, and continued marks speech already under
    way (a delta within 1.5 s before the beat). Check said against the beat text to attribute it.
    A beat the provider never acknowledged (no *.appended with its event_id) is undelivered: it is
    reported but left out of beat_summary, so a failed send never reads as silence."""
    out = [e for e in result["events"] if e["type"] == "session.output_transcript.delta"]
    sent = [e for e in result["events"] if e["type"] == "probe.beat.sent"]
    acked = {e.get("client_event_id") for e in result["events"] if str(e.get("type", "")).endswith(".appended")}
    rows = []
    for i, b in enumerate(sent):
        until = sent[i + 1]["recv_ms"] if i + 1 < len(sent) else b["recv_ms"] + BEAT_GAP_MS
        hit = next((e for e in out if b["recv_ms"] < e["recv_ms"] <= b["recv_ms"] + window_ms), None)
        rows.append({"scenario": result["scenario"], "rep": result["rep"], "variant": b["variant"], "beat": b["index"],
                     "delivered": b.get("event_id") in acked,
                     "spoken": hit is not None, "latency_ms": hit["recv_ms"] - b["recv_ms"] if hit else None,
                     "continued": any(b["recv_ms"] - 1500 <= e["recv_ms"] <= b["recv_ms"] for e in out),
                     "said": "".join(e.get("delta", "") for e in out if b["recv_ms"] < e["recv_ms"] <= until).strip() or None})
    return rows


def ask(result: dict) -> dict | None:
    """For a scenario ending in a question: did the Voice delegate it or answer at once, how soon after
    the true end of the question did it speak, and did the answer reflect the latest delivered beat?
    narrated counts beats the Voice spoke unprompted (speech within 3 s, before the question began)."""
    rule = ASKS.get(result["scenario"])
    if not rule:
        return None
    ev, q = result["events"], result["lines"][-1]
    out = [e for e in ev if e["type"] == "session.output_transcript.delta"]
    acked = {e.get("client_event_id") for e in ev if str(e.get("type", "")).endswith(".appended")}
    before = [e for e in ev if e["type"] == "probe.beat.sent" and e["event_id"] in acked and e["recv_ms"] < q["start_ms"]]
    answer = "".join(e.get("delta", "") for e in out if e["recv_ms"] > q["end_ms"]).strip()
    first = next((e["recv_ms"] for e in out if e["recv_ms"] > q["end_ms"]), None)
    return {"scenario": result["scenario"], "rep": result["rep"], "lane": result["beat_lane"],
            "beats_before_question": len(before),
            "narrated": sum(any(b["recv_ms"] < e["recv_ms"] <= min(b["recv_ms"] + 3000, q["start_ms"]) for e in out) for b in before),
            "speaking_at_question": any(q["start_ms"] - 1500 <= e["recv_ms"] <= q["start_ms"] for e in out),
            "delegated": any(e["type"] == "session.delegation.created" and e["recv_ms"] > q["start_ms"] for e in ev),
            "latency_ms": first - q["end_ms"] if first is not None else None,
            "latest_beat": before[-1]["text"] if before else None,
            "reflects_latest": bool(re.search(rule["latest"], answer, re.I)) if before else None,
            "mentions_earlier": bool(re.search(rule["stale"], answer, re.I)) if before else None,
            "answer": answer or None}


def beat_summary(rows: list[dict]) -> dict:
    out = {}
    for r in rows:
        s = out.setdefault(r["variant"], {"sent": 0, "spoken": 0, "undelivered": 0, "latencies_ms": []})
        if not r["delivered"]:
            s["undelivered"] += 1
            continue
        s["sent"] += 1
        if r["spoken"]:
            s["spoken"] += 1; s["latencies_ms"].append(r["latency_ms"])
    return out


def calibration(result: dict) -> list[dict]:
    """Transcript timestamps against ground truth: do start_ms and end_ms share our audio clock?"""
    inputs = [e for e in result["events"] if e["type"] == "session.input_transcript.delta"]
    out = []
    for line in result["lines"]:
        mine = [e for e in inputs if line["start_ms"] - 1000 <= e.get("start_ms", -9e9) <= line["end_ms"] + 500]
        if mine:
            out.append({"line": line["text"][:30], "true_start": line["start_ms"], "true_end": line["end_ms"],
                        "tx_start": min(e["start_ms"] for e in mine), "tx_end": max(e.get("end_ms", 0) for e in mine),
                        "tx_last_recv": max(e["recv_ms"] for e in mine), "deltas": len(mine)})
    return out


async def main():
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("--reps", type=int, default=1)
    p.add_argument("--only", default=",".join(SCENARIOS))
    p.add_argument("--model", default=os.environ.get("OPENAI_LIVE_MODEL", "gpt-live-1.2"))
    p.add_argument("--ack-ms", type=int, default=400)
    p.add_argument("--reply-ms", type=int, default=2500)
    p.add_argument("--caller-voice", default="Samantha")
    p.add_argument("--beat-lane", choices=["thinking", "thinking-quiet", "instructions", "none"], default="thinking",
                   help="how scenarios in BEATS send Progress Beats: thinking as production, thinking with a do-not-say prefix, instructions, or none at all")
    p.add_argument("--out", type=Path, default=Path("/tmp/dwprobe/runs") / time.strftime("%Y%m%d-%H%M%S"))
    p.add_argument("--analyze", type=Path, help="re-analyze a previous --out directory without calling the API")
    args = p.parse_args()

    if args.analyze:
        results = [json.loads(f.read_text()) for f in sorted(args.analyze.glob("*.json"))]
    else:
        load_dotenv(ROOT / ".env")
        args.out.mkdir(parents=True, exist_ok=True)
        cache = Path("/tmp/dwprobe/tts"); cache.mkdir(parents=True, exist_ok=True)
        fe = frontend()
        client = AsyncOpenAI()
        results = []
        for rep in range(args.reps):
            for name in args.only.split(","):
                print(f"running {name} #{rep}", file=sys.stderr)
                results.append(await run(client, name, rep, fe, args, cache))
        print(f"raw events: {args.out}", file=sys.stderr)
    beat_rows = [r for res in results for r in beats(res)]
    asks = [a for res in results if (a := ask(res))]
    print(json.dumps({"delegations": [r for res in results for r in analyze(res)],
                      **({"beats": beat_rows, "beat_summary": beat_summary(beat_rows)} if beat_rows else {}),
                      **({"asks": asks} if asks else {}),
                      "calibration": [dict(c, scenario=res["scenario"], rep=res["rep"]) for res in results for c in calibration(res)]}, indent=1))


if __name__ == "__main__":
    asyncio.run(main())
