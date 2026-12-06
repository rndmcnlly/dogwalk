# Browser voice experiment

Run from the Dogwalk checkout, with the turn-head backend and an NRP key available:

```bash
uv run --script prototypes/browser_voice/voice.py
```

Open <http://127.0.0.1:8772/> in Chrome and select **Start microphone**. Try “Remember the code word cobalt. Tell me a long story about a lighthouse.” Speak over the reply with “No, stop the story. Change the code word to amber.” Then ask “What is the code word now?”

The page starts in **full duplex** with **Samantha through Web Audio**. The speaking policy can be changed during a call; the reply voice and capture settings apply to the next call. The selector is the experiment: listen to the same exchange under each policy before choosing one.

- **Speech input:** Speakrail's `turn-head-2611` audio.cpp fork, with the Voxtral Mini 4B Realtime 2602 GGUF and the attached Speakrail 2611 `.vxth` head. The app expects model ID `voxtral-rt` at `http://127.0.0.1:8090`; use `--asr` to change the port.
- **Reasoning:** NRP, `nrp/deepseek-v4-flash` at `https://ellm.nrp-nautilus.io/v1`, with `reasoning_effort: "none"`. The key is read from `NRP_API_KEY` or `--text-key-file` (default `~/.tokens/nrp-api`, either a raw key or a shell `export`). The browser never talks to NRP; the loopback server proxies the request. There is no local LLM, no oMLX endpoint and no fallback. The page shows `Reasoning model: NRP deepseek-v4-flash (no local LLM)` and includes the model in the connection status and trace. `--text` is rejected unless it points at `ellm.nrp-nautilus.io`.
- **Speech output:** the default is macOS `say` with Samantha, rendered to a 22,050 Hz mono WAV and played through the page's Web Audio graph. That graph is what Chrome's echo canceller uses as its reference. `?tts=browser` or the **Reply voice** selector uses browser `speechSynthesis` instead, which is outside that graph and is not cancelled; see the measurements below. The old `?tts=pcm` URL still selects Samantha.

The browser streams 40 ms PCM packets even while speaking. The recognizer sends an eight-value turn-head vector every 80 ms. Two consecutive quiet frames with a confident completion signal can trigger a snapshot peek to retrieve words still inside the recognizer's 480 ms emission delay. Requiring a second frame prevents a single-frame spike from cutting off a word. A silence fallback handles missed endpoints; `?endpoint=head-only` disables it.

Endpoints arm only after a new lexical token; a failed peek waits for the live stream to decode through the same boundary. The default peek is eight frames; `--peek-frames 10` trades more compute for a longer snapshot drain.

The browser traces the head's audio clock, endpoint, peek, delegation, first token and playback, and flags missing turn-head vectors visibly. The `ant80`, `ant160` and `ant240` probabilities are visible for inspection; anticipatory peeks and speculative text generation are disabled.

The app binds only to loopback and uses one conversation at a time. It does not call the deployed Dogwalk Voice Agent, Session Orchestrator or any Agent tools.

## Capture constraints and what Chrome granted

The page asks for these explicitly:

```js
{channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true}
```

The three checkboxes and `?ec=0&ns=0&agc=0` turn them off for experiments. After `getUserMedia`, the page reads `track.getSettings()` and shows the granted values, so there is no guessing about which ones Chrome actually applied.

Measured on this Mac's built-in microphone, Chrome 158:

| Requested | echoCancellation | noiseSuppression | autoGainControl | channelCount | sampleRate |
|---|---|---|---|---|---|
| The old page: EC and NS true, AGC unspecified | true | true | **true** (Chrome default) | 1 | 48000 |
| All three explicit true | true | true | true | 1 | 48000 |
| All three false | false | false | false | 1 | 48000 |

So the old page already had AGC on by default; the change makes it explicit and visible. The real device capabilities were `echoCancellation: [true, false, "remote-only", "all"]`, `noiseSuppression: [true, false]`, `autoGainControl: [true, false]`. Chrome reported the same values with a fake device, which is what the automated checks use.

The page also labels the browser `speechSynthesis` option with the measured warning: it is outside the echo-cancellation reference.

## Is the reply in the echo-cancellation reference?

Yes for Samantha through Web Audio; no for browser `speechSynthesis`. This was measured acoustically, with a headed Chrome page on this Mac's built-in microphone and speakers at normal volume. The same Samantha phrase was played through each path, and the microphone residual was measured at a `MediaStreamAudioSourceNode` with capture echo cancellation on and off.

| Reply path | AEC | baseline mic RMS | during-playback mic RMS | p90 |
|---|---|---|---|---|
| Web Audio, Samantha WAV | on | 0.0130 | **0.0006** | 0.0018 |
| Web Audio, Samantha WAV | off | 0.0204 | 0.0644 | 0.1007 |
| `speechSynthesis`, Samantha | on | 0.0128 | **0.0627** | 0.1192 |
| `speechSynthesis`, Samantha | off | 0.0023 | 0.0651 | 0.1321 |

Web Audio playback was reduced by about 41 dB when AEC was on. `speechSynthesis` was not reduced at all: 0.0627 against 0.0651, still about five times the room baseline. That is the root cause of the live stumble. The browser was hearing its own `speechSynthesis` reply, the turn head reported speech, the energy guard passed, and three speaking frames cancelled the reply. Samantha through Web Audio gives the echo canceller the reference signal it needs.

Reproduce the acoustic measurement in a quiet room at normal speaker volume:

```bash
uv run --script prototypes/browser_voice/echo_path_check.py
```

It opens a headed Chrome window, plays the same phrase through both paths with AEC on and off, and prints the residual RMS statistics. It uses the built-in speakers and microphone; it does not run in the headless self-echo check.

## Speaking policies

Choose **Speaking policy** in the page or use `?policy=full-duplex`, `?policy=self-speech`, or `?policy=half-duplex`. The selector can change while a call is live; the server switches immediately.

- **Full duplex:** no gate. This is the old behaviour, kept as the baseline. With Samantha through Web Audio, Chrome's AEC normally removes the reply. If AEC fails, or if you choose browser `speechSynthesis`, the reply can cancel itself.
- **Self-speech:** ignore the transcript and the turn-head frames whose likely source is the assistant's own playback, while still allowing a real barge-in. The server compares the microphone with the exact reply PCM laid out as one continuous reference timeline across recent clauses, then searches ±1.2 s of lag for it. That span matters: at a clause boundary the microphone is still hearing the tail of the previous clause while the new one has started, and a search that only looks at the open clip loses it. Frames with correlation at least 0.7 and a microphone no more than 2.2 times the reference are treated as echo, as is any frame matching at 0.85 or better regardless of level, since microphone gain can make the echo louder than the reference. A frame much quieter than the reference is also treated as echo. A barge-in needs three voiced frames above 1500 RMS that are not echo, so loud real speech still interrupts. If a self transcript slips through, the commit is discarded when at least 75% of its content words appeared in the reply within the last 30 seconds, the endpoint is within 3 s of playback, and the transcript is not a question. Browser `speechSynthesis` has no PCM reference; in that mode the gate falls back to ignoring frames below 8000 RMS while the reply is sounding, so only a clearly loud voice interrupts.
- **Half duplex:** the recognizer receives digital silence while the reply is playing. No self interruption and no barge-in during playback.

`gap_ms` in the trace is the endpoint's audio time minus the end of the most recent reply playback; it is 0 when the endpoint is inside the reply. `was_speaking` records the same fact for the frame. `self_score` is the echo correlation, `self_frames` counts gated frames in the utterance, and `self_transcript_ignored` records a transcript the content gate discarded.

### Which policy to start from

The page starts in **full duplex with Samantha through Web Audio**, which is the validated default: Adam used it live and reported that it no longer stumbles or answers itself. That works because Chrome's echo canceller can subtract a reply it rendered itself, measured at about 41 dB below the microphone baseline. **Self-speech** and **half duplex** remain as experiments. Self-speech last produced a clean run before the clause-boundary fix described above and has not been re-verified since; treat it as untested rather than as the safer choice.

## Self-audio replay check

This is the mechanism check, runnable without speaking into the microphone:

```bash
uv run --script prototypes/browser_voice/self_echo_check.py \
  --url http://127.0.0.1:8772 --all
```

It uses installed Chrome and replaces `getUserMedia` with a Web Audio `MediaStream`, so Chrome's echo cancellation is bypassed. That is deliberate: it tests the recognizer and the gate against the worst case, where the reply reaches the microphone at full level. It runs two scenarios for each policy, each on a fresh conversation:

- **during:** stream each reply clause back into the microphone while it plays. This is the realistic echo timing.
- **after:** let one full reply finish, then feed all of its captured PCM into the microphone at once. This isolates what the recognizer does with the assistant's words and shows the endpoint and delegation they cause.

Traces are saved as `.local/browser-voice-self-echo-{policy}-{scenario}.json`. The check prints `interrupted`, `endpoint`, `transcript`, `gated_frames`, `gate_labels`, `self_score` statistics, and whether the transcript was delegated.

Measured on this Mac with NRP and Samantha:

| Policy | while-playing echo | after-playing echo |
|---|---|---|
| full duplex | interrupted generation 1 **401 ms** after echo onset, `self_score` 1.0, trigger RMS 7527 | the entire reply was transcribed verbatim, ended at `silence fallback` with `gap_ms` 12440, and was **delegated as a user turn** |
| self-speech | pre-fix run: no interruption, 116 frames gated, one residual transcript discarded. After the clause-boundary timeline fix the gate has not been re-run; one earlier run of the new code interrupted itself 7.4 s after echo onset, which is what the wider search and 3 s commit window are meant to catch | pre-fix: not a realistic timing; the 11.7 s gap fell outside the old 800 ms commit window. The 3 s window now covers it, unverified |
| half duplex | **no interruption**, 132 frames gated as `half-duplex`, no transcript, no delegation | not applicable; the microphone returns after playback |

The after-playing full-duplex result is the clearest reproduction: the recognizer heard the assistant's own sentence and turned it into a user turn. The while-playing full-duplex result is the live stumble itself: the reply was cancelled by its own first syllable. Chrome's echo cancellation prevents both when the reply is played through Web Audio, which is why that is the default; the self-speech gate is a software backstop for when it is not.

The check also records the policy and model in the trace. The `connected` event contains `text_backend: "NRP"`, `model: "deepseek-v4-flash"` and the policy.

## What the earlier barge-ins actually were

The three earlier traces, `.local/browser-voice-native.json`, `.local/browser-voice-pcm.json` and `.local/browser-voice-head-only.json`, each contain one barge-in while the first reply is playing. The correction fixture is injected by `playtest.py` immediately after it observes `playback_start`, which made the old claim look causal. The timing does not support that.

| Trace | reply starts (server ms) | interruption (server ms) | interruption after start | first decoded correction word, audio clock | interrupt audio clock | word arrives after interrupt |
|---|---|---|---|---|---|---|
| native | 7730 | 8152 | 422 ms | “No” at 8800 → audio 8320 | 7920 | 400 ms |
| pcm | 8576 | 9031 | 455 ms | “No” at 9600 → audio 9120 | 8800 | 320 ms |
| head-only | 8875 | 9265 | 390 ms | “No” at 9920 → audio 9440 | 9040 | 400 ms |

The turn head emits text 480 ms after the audio it describes, so the `audio_ms` of the first decoded “No” is 480 ms before the trace line that carries it. In all three runs the barge-in threshold was met **before** that word existed. The three speaking frames that triggered it begin at or just after the reply's onset: native 7760 (30 ms after playback start), pcm 8560 (16 ms before the reported start, with its 160 ms RMS window already including the reply), and head-only 8880 (5 ms after). Those frames carried the assistant's own audio, not the correction. The correction fixture kept playing after the reply was cancelled, which is why it was still transcribed as the next turn. All three earlier cancellations were the assistant's own voice.

This also explains why `playtest.py` passed: it asserts that the correction was transcribed and that generation 1 stopped, not that the correction caused the stop. The self-echo check isolates that causality.

## Reproduce the audio playtest

```bash
uv run --script prototypes/browser_voice/playtest.py \
  --trace .local/browser-voice-pcm.json
```

This uses installed Chrome and feeds synthetic speech into the browser as a real-time `MediaStream`, through the same audio worklet, WebSocket and recognizer as microphone input. It asserts that the first reply begins, the second utterance interrupts it, and the third reply reflects the correction. It does not test a physical microphone or acoustic echo. To try native browser TTS, pass `--url http://127.0.0.1:8772/`. To repeat the PCM test with head-only endpoints, pass `--url 'http://127.0.0.1:8772/?tts=pcm&endpoint=head-only'` and use a different `--trace` path. To exercise the speaking policy, pass `--url 'http://127.0.0.1:8772/?tts=pcm&policy=self-speech'`. The test saves the trace even if an assertion fails.

The PCM trace's **First non-silent playback sample** is measured at a Web Audio analyser feeding the browser's output. This excludes the Mac's output-device latency and speaker acoustics. Browser `speechSynthesis` exposes a start callback, with no PCM tap; the trace labels this separately.

On the M3 Max with NRP and Samantha through Web Audio, the latest self-speech playtest passed all three turns. From the end of fixture speech to the endpoint was 603 / 329 / 364 ms. Delegation reached the first NRP token in 212 / 223 / 151 ms. The correction cancelled local playback 251 ms after the correction fixture started. These are single runs, not a latency distribution.

## Native ASR launch

The playtest uses `speakrail/audio.cpp` commit `c40b5e0`, Metal on the M3 Max, and `audio-cpp/audio.cpp-gguf`'s `voxtral-mini-4b-realtime-2602-q4_k.gguf`. Build from the fork checkout with:

```bash
scripts/build_metal.sh --build-type Release --archs arm64 --model-set custom \
  --models voxtral_realtime --target audiocpp_server -j 14
```

The self-contained local configuration is `.local/assets/server.turnhead.json`: model ID `voxtral-rt`, `family: "voxtral_realtime"`, `task: "asr"`, `mode: "streaming"`, the local GGUF path, `session_options.voxtral_realtime.turn_head` pointing at `.local/assets/turn_head.vxth`, `host: "127.0.0.1"`, `port: 8090`, `backend: "metal"`, `threads: 4`, `lazy_load: false`. Start it with:

```bash
.local/run_turnhead.sh start
```

`status` and `stop` are also supported. The server is loopback-only and does not touch the Homebrew `audiocpp_server` or production Dogwalk.

## Sources

- [Speakrail turn-head model card](https://huggingface.co/speakrail/speakrail-voxtral-realtime-2602-turnhead-2611): output probabilities, audio-clock alignment, recommended turn rules and decoder peek.
- [Interactive Qwen4 voice post](https://www.reddit.com/r/LocalLLaMA/comments/1ydmhk9/i_turned_qwen_4_35b_into_an_interactive_voice/) and [Speakrail's Qwen experiments](https://github.com/speakrail/speakrail#coding-agent-experimental): the pattern of letting lightweight turn handling hand off to a stronger text model. The prototype now uses NRP for that text model; the posts are background, not a local-model dependency.
