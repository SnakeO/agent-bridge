# Demo video

The motion graphics for the main README. The whole video is one web page, `index.html`: a paused GSAP timeline drives
four sessions in a shared workspace, with a moving pulse tracing each local handoff. Each
frame is a pure function of time, so a headless browser can render it frame by frame.

The active session is highlighted. The terminal rows summarize the exchange rather than reproducing raw tool output.

| Path | What it is |
|---|---|
| `index.html` | The animation. `window.seek(t)` draws time `t`; `window.DURATION` is the length. |
| `assets/icon.svg` | The plugin icon, copied from `plugins/agent-bridge/assets/icon.svg`. |
| `vendor/` | GSAP 3.15 ([standard license](https://gsap.com/standard-license)). |
| `tools/render_stream.py` | Headless renderer: parallel workers piping frames into ffmpeg. |
| `tools/mix.py` | Mixes the music and sound effects from `sfx/cues.json` and muxes them onto the video. |

## Preview

Serve the folder and open the page:

```bash
python3 -m http.server 8790 --bind 127.0.0.1 --directory docs/demo-video
# http://127.0.0.1:8790/?play     plays it in real time, looping
# http://127.0.0.1:8790/?t=10.6   shows one moment
```

## Render

Needs Python 3.11 with `playwright`, `numpy` and `pillow` (plus `playwright install chromium`), and `ffmpeg`. With the
folder served as above:

```bash
cd docs/demo-video
python3.11 tools/render_stream.py stills --port 8790 --dir stills 3.5 6.05 10.6     # PNGs of single moments
python3.11 tools/render_stream.py video --port 8790 --workers 4 \
  --out out/agent-bridge-demo-silent.mp4 --sheet out/sheet.jpg              # 1920×1080, 30 fps, silent
python3.11 tools/mix.py --mux out/agent-bridge-demo-silent.mp4:out/agentbridge-four-agents.mp4
```

The finished video is about 4 MB, well under GitHub's 10 MB limit for videos in a README.

## Sound

`sfx/cues.json` lists every sound: when it plays, which take, its gain and why. `mix.py` lays the effects over the
music, normalizes to -16 LUFS (true peak -1.5 dB) and writes `sfx/mix.wav`.

The music and effects in `sfx/raw/` are ElevenLabs generations from a paid plan, so commercial use is covered with no
attribution. The music take resolves at 17.16 s, so one bar is played twice to land its final chord just after the
end-card title.

## Timeline

| Time | Beat |
|---|---|
| 0 – 6 | Codex finds three peers with `list_agents` and asks the API owner about token expiry. |
| 6 – 10.47 | Claude Code checks the API and sends the units to omp. |
| 10.47 – 14 | omp patches the client and requests a login test from Antigravity. |
| 14 – 16.8 | Antigravity runs the tests and reports back to Codex. |
| 16.8 – 23.6 | The original session gets the result, then the project link appears. |
