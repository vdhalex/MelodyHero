# Demo video transcript

[melodyhero-demo.mp4](melodyhero-demo.mp4) · 3:13 · 1920×1080, 60 fps

The narration is synthesised speech generated offline (Kokoro TTS). The
gameplay was rendered frame by frame from the real game in capture mode
(`?capture`): the game runs on a fixed 60 fps clock, an automated player presses
keys with human-like timing errors (σ = 22 ms, a few deliberate misses), and the
soundtrack is the game's own Web Audio graph rendered offline. That makes the
picture and the hit sounds frame-accurate.

## 0:00 · Title

> This is MelodyHero. Drop in a song, it finds the melody, and you play it on
> four keys. Here's what I changed, and why.

## 0:08 · Before

Footage of the original build, then the problems measured in a headless browser.

> Before, the game ran from a hand-edited webpack bundle that no longer matched
> its own source files, and it had real runtime bugs. I measured them in a
> headless browser. During the first song, two render loops ran at once. After
> one replay there were two hundred and fifty-seven, firing over fifteen
> thousand animation callbacks a second. The results screen re-bound its upload
> handler every frame, so a single file pick sent two hundred and fifty-five
> uploads, each one a Python analysis. And notes fell at about twice the song's
> tempo, while the song itself never played.

## 0:45 · New architecture

> So I rebuilt it in layers. The server is now a small Express app with upload
> limits, temp-file cleanup, timeouts and caching, and node_modules and sixty
> megabytes of uploaded WAV files are out of git. The Python analyzer had a bug:
> it read the pitch for onset i at i seconds, instead of at the onset's time.
> That's fixed, Melodia is now optional with a pYIN fallback, and the unfinished
> RMS gating is done. If Python isn't available at all, the browser analyzes the
> song itself in a Web Worker. And the client is plain ES modules, so there's no
> bundle to drift out of date again.

## 1:23 · Feel

> For feel, the song's audio clock is now the master clock. Every note's
> position is computed from it each frame, so dropped frames can't push the
> chart out of sync. Key presses are judged at the moment of the key event, not
> on the next frame. There are Perfect, Great and Good timing windows, a combo,
> and a multiplier up to four times. There's exactly one render loop, and the
> glow effects are pre-rendered sprites with pooled particles, so nothing
> allocates mid-song.

## 1:51 · Gameplay

A full run of *Lantern Run* on Normal (grade A: 122 Perfect, 1 Great, 3 Miss,
max combo 62).

> Here's an original track I wrote for this demo, Lantern Run, charted
> automatically by the analyzer. Each hit plays the detected pitch of that note,
> misses flash the lane and duck the music, and the highway pulses on the beat.

## 2:42 · Results and polish

> The results screen grades your run, and if you're consistently early or late
> it offers a one-click audio offset. There's pause with a count back in, note
> speed, volume and reduced-effects settings, touch controls, and three
> difficulties that thin the chart by onset strength.

## 2:59 · Outro

> Ninety-nine automated tests cover the game logic, the clock, the server and
> both analyzers. One render loop, a steady sixty frames per second. Thanks for
> watching.
