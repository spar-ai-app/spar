# spar pong status animations: design spec

## 1. Motion language

**Core rule:** one moving thing per line. The ball moves; text does not. Remove the current `shimmer()` and the per-agent `GLYPH` spinners, because they compete with the ball.

### Clock and frame rate
- Tick every 80 ms (12.5 fps). The Limit animation ticks every 500 ms.
- Every frame is a pure function of `(state, now - t0, caps)`. Never count frames with `f++`. This is what makes snapshots deterministic.
- Skip the write if the frame string equals the last one. Call `timer.unref()`.
- Hide the cursor with `\x1b[?25l` on start. Restore it with `\x1b[?25h` in `stop()` and in `exit` and `SIGINT` handlers.

### Sub-character grid
The court is `W` cells wide, drawn as a braille dot grid of `2W` by 4 dots. Braille base is U+2800; add these bits per dot:

| row | left column | right column |
|---|---|---|
| 0 | 0x01 | 0x08 |
| 1 | 0x02 | 0x10 |
| 2 | 0x04 | 0x20 |
| 3 | 0x40 | 0x80 |

- The ball is 2 by 2 dots at `(bx, by)`, with `bx` in `0..2W-2` and `by` in `0..2`.
- Aligned ball (even `bx`): `⠛` high, `⠶` middle, `⣤` low.
- Straddling ball (odd `bx`): `⠘⠃` high, `⠰⠆` middle, `⢠⡄` low.
- Empty cells are a normal space, never U+2800, because some fonts draw it with visible dots.
- The net is `┊` at cell `W/2`. The ball replaces it while passing. Trail dots never replace it.
- Trail: one dot at the ball's top-left position 80 ms ago and one at 160 ms ago, in court grey. Skip a trail dot if it lands in a cell the ball occupies.

### Easing
| Use | Curve | Why |
|---|---|---|
| Ball flight | `drag(u) = 1.3u - 0.3u²` | Fast off the paddle, slower on arrival |
| Pass between paddles (Doubles) | easeInOutCubic | A placed pass, not a hit |
| Tool pellets, image scan | linear | Machine work looks mechanical |
| Roll to a stop (Game) | easeOutCubic | Friction |

### Paddle anticipation and follow-through
Timed around the contact instant, which is known from the clock:

| Phase | When | Left glyph | Right glyph |
|---|---|---|---|
| Anticipation (pull back) | 160 ms before contact | `▏` | `▕` |
| Hit | 0 to 80 ms | `█` | `█` |
| Follow-through | 80 to 240 ms | `▌` bold | `▐` bold |
| Rest | otherwise | `▌` | `▐` |

### Color
| Role | Dark or unknown theme (256) | Light theme (256) | Truecolor (dark) |
|---|---|---|---|
| orange | 209 | 166 | #ff875f |
| green | 42 | 28 | #00d787 |
| purple | 141 | 92 | #af87ff |
| blue | 75 | 26 | #5fafff |
| court, trail, idle paddle, timer | 245 | 243 | #8a8a8a |
| accent (point flash, limit word only) | 221 | 136 | #ffd75f |

- The ball takes the color of the player who last hit it. The active paddle and name use the player color.
- Never use explicit white (`97`) or black. Use bold with the default foreground for emphasis. Use grey 245 rather than SGR 2 for de-emphasis, because dim is not supported everywhere.
- Light theme: detect when the last field of `COLORFGBG` is 7 or 15, or use a `SPAR_THEME=light|dark` override.
- Truecolor only when `COLORTERM` is `truecolor` or `24bit`.

### Glyph tiers
| Tier | When | Ball | Paddles | Net |
|---|---|---|---|---|
| braille | default | as above | block elements | `┊` |
| blocks | legacy conhost (win32 with no `WT_SESSION` and no `TERM_PROGRAM`), `TERM=linux` | `▄` and `▀`, one cell per step | same | `┊` |
| ascii | non-UTF-8 locale, or `SPAR_GLYPHS=ascii` | `o` | `|` | `:` |

### Fallbacks
- **NO_COLOR:** no SGR codes at all. The idle paddle becomes the thin glyph (`▏` or `▕`) so the active side reads by shape.
- **Reduced motion** (`SPAR_ANIM=off`, `--no-anim`, `TERM=dumb`, or `CI` set): static court with the ball parked at the active paddle, redrawn once per second for the timer and step text only. No flourish.
- **Non-TTY:** keep today's behavior. One plain line per event, no `\r`, no escapes.

### Line layout
```
  ▌⠂⠐ ⠶        ┊           ▐  Claude    41s  Reading lib/ui.js…
```
- Order: 2 spaces, court, 2 spaces, name in player color, timer, step text.
- The timer sits before the step text and is right-aligned in 5 columns (`  41s`, ` 1m05`), so it never jumps when the step changes.
- A new step shows bold for 480 ms, then normal weight.
- Step text is stripped of control characters and truncated with `…` so the whole line is at most `columns - 1`. Measure display width, counting CJK and emoji as 2.

| Columns | Court width W | Notes |
|---|---|---|
| 80 or more | 24 | full layout |
| 60 to 79 | 16 | full layout |
| 40 to 59 | 10 | step text shortened first |
| 20 to 39 | none | `● Claude  41s  step…` |
| under 20 | none | `Claude 41s` |

### Mode switching
A new mode takes effect at the next contact with the active paddle, or after 800 ms, whichever comes first. A mode stays at least 400 ms, so short tool calls do not flicker. Add `stop.mode(kind)` and have adapters pass explicit kinds rather than guessing from step text.

## 2. The seven animations

All strips show W=24 with the left player active unless noted. Mirror for the right player.

### 2.1 Serve (thinking, writing)
A full-court rally against the far side.

- Cycle: 3200 ms (40 ticks), 1600 ms per leg.
- Outbound: `bx = round(46 * drag(k/20))`. Inbound: `bx = 46 - round(46 * drag((k-20)/20))`.
- Height: `by = [1,1,1,0,0,0,1,1,1,2,2,2][k % 12]`, a gentle zigzag.
- Paddle: anticipation on ticks 38 and 39, hit on 0, follow-through on 1 and 2.
- Step text: "Thinking", then "Writing · 312 words".

```
tick 38  ▏ ⠰⠆⠐        ┊           ▐
tick 39  ▏ ⠛⠐         ┊           ▐
tick 0   █⠶⠑          ┊           ▐
tick 1   ▌⠂⠰⠆         ┊           ▐
tick 2   ▌⠂⠐ ⠶        ┊           ▐
tick 3   ▌ ⠐ ⠂⠘⠃      ┊           ▐
tick 10  ▌           ⠂┊⣤          ▐
tick 20  ▌            ┊        ⠐⠂⠶▐
```

### 2.2 Return (reviewing)
A short volley on the reviewer's half only. The ball keeps the author's color, because it is their work being inspected.

- Cycle: 1440 ms (18 ticks), 720 ms per leg, flat height `by = 1`.
- Range for a right-side reviewer: `bx` 26 to 46. Leaving the paddle: `bx = 46 - round(20 * drag(k/9))`. Returning: `bx = 26 + round(20 * drag((k-9)/9))`.
- The net flashes `│` for one tick when the ball touches it (tick 9).
- Paddle: anticipation on tick 17, hit on 0, follow-through on 1 and 2.

```
tick 17  ▌            ┊       ⠐⠐⠶ ▕
tick 0   ▌            ┊        ⠐⠂⠶█
tick 1   ▌            ┊        ⠰⠆⠂▐
tick 9   ▌            │⠶⠒         ▐
```

### 2.3 Drill (tool use)
The ball parks low at the active paddle. Small pellets run along the floor on the active half.

- Pellets move one dot per tick, linear, repeating every 8 ticks (640 ms).
- Dot `x` on row 3 is lit when `2 <= x <= 23` and `(x - 2 - tick) mod 8 == 0`.
- Running a command: pellets flow away from the paddle. Reading or searching files: reverse the direction so they flow toward it.

```
tick 0   ▌⣤⡀   ⡀   ⡀  ┊           ▐
tick 1   ▌⣤⢀   ⢀   ⢀  ┊           ▐
tick 2   ▌⣤ ⡀   ⡀   ⡀ ┊           ▐
tick 4   ▌⣤  ⡀   ⡀   ⡀┊           ▐
tick 6   ▌⣤   ⡀   ⡀   ┊           ▐
```

### 2.4 Timeout (rate limit)
The player sits down (thin paddle). A floor line shows the time left, and the ball rolls home as it drains.

- Tick: 500 ms. Ball cell is `floor(r * (W-1))`, where `r` is the fraction remaining. Cells before it are `⣀`.
- The ball alternates `⣤` and `⣶` every 1000 ms, a slow breath.
- If the reset time is unknown, there is no line and the ball breathes beside the net.
- Text: the word "limit" in accent, then a countdown: `Claude  limit · resumes in 4m 12s`.

```
r=1.0    ▏⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀┊⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣤▐
r=0.5    ▏⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣤┊           ▐
r=0.1    ▏⣀⣀⣤         ┊           ▐
```

### 2.5 Develop (image generation)
The court becomes a canvas with no net. A scan head sweeps across four times, and the texture gets denser each pass.

- The head moves one cell per tick, 24 ticks per pass (1920 ms).
- Cells behind the head show the current pass glyph; cells ahead show the previous pass.
- Pass glyphs: `⢁`, `⢕`, `⣝`, `⣿` (an ordered dither, so it looks even).
- The head is `⣿` in player color. Developed cells are grey.
- After pass 4, hold the full `⣿` row in player color for 8 ticks, then restart. Cycle: 8320 ms.

```
pass 1, tick 6   ▌⢁⢁⢁⢁⢁⢁⣿                 ▐
pass 2, tick 6   ▌⢕⢕⢕⢕⢕⢕⣿⢁⢁⢁⢁⢁⢁⢁⢁⢁⢁⢁⢁⢁⢁⢁⢁⢁▐
hold             ▌⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿▐
```

### 2.6 Doubles (plan or orchestration, 3 to 6 players)
One paddle per player across a 26-cell strip, at columns `round(i * 25 / (N-1))`. The outer paddles are `▌` and `▐`; the inner ones are `│`.

- Busy paddles are in player color, idle and finished ones grey.
- The ball is passed between busy players in order: 640 ms travel (easeInOutCubic), then a 320 ms hold. The receiving inner paddle shows `┃` for one tick.
- One busy player: the ball moves 3 cells out and back in front of that paddle, 960 ms cycle.
- No busy player (the orchestrator is thinking): the ball bobs at the center.
- There is no trail. Paddle cells always win over the ball.
- Text: `plan · 2 of 4 working · Gemini: reading files`.

Four players, a pass from player 1 to player 2:
```
tick 0   ▌⠶      │        │       ▐
tick 3   ▌ ⠰⠆    │        │       ▐
tick 4   ▌   ⠶   │        │       ▐
tick 8   ▌      ⠶┃        │       ▐
```

### 2.7 Point and Game (done)
A short flourish of 4 or 5 frames at 80 ms, the last held for 240 ms. Then write `\r\x1b[K` and print the existing plain result lines. Skip the flourish on errors, non-TTY and reduced motion.

**Point** (the reviewer on the right sends the work back): a smash past the author.
```
P1   ▌            ┊          ⠶█
P2   ▌            ┊ ⠶⠒⠒⠒⠒     ▐
P3   ▌    ⠶⠒⠒⠒⠒   ┊           ▐
P4   ▏            ┊           █
P5   ▏          1 ┊ 2         █
```
The ball and streak are in the scorer's color. The scorer's new score is bold accent.

**Game** (the reviewer passes the work): the ball is let through and rolls to rest at the net.
```
G1   ▌            ┊          ⠶▐
G2   ▌            ┊    ⣤      ▐
G3   ▌            ┊⣤          ▐
G4   █          2 ┊ 1         █
```

### Fallback tiers per animation
| Animation | blocks tier | ascii tier |
|---|---|---|
| Serve, Return | `▄` and `▀` alternating every 3 ticks, no trail | `o` |
| Drill | pellets `▁` | `.` |
| Timeout | line `▁`, ball `▄` | `_` and `o` |
| Develop | `░ ▒ ▓ █` per pass | `. : # #` |
| Doubles | ball `▄` | `o`, paddles `|` |
| Point | streak `─` | `-` |

## 3. In-chat status card

The card is an extra. Every tool result must still carry a full plain-text status, so nothing is lost if the host ignores the card.

### Wiring (verify against the current MCP Apps spec)
- Register one resource, `ui://spar/status`, as a single HTML file with inline CSS and JS. No network requests, no external fonts, under 10 KB.
- Tools that start or poll a run point to it in their `_meta` UI field.
- The card talks to the host over the postMessage bridge to receive tool results and to call `spar_get_run`.

### Layout
Width 100%, maximum 480 px, fixed height 112 px, 12 px padding.

| Row | Height | Content |
|---|---|---|
| 1 | 16 px | "spar" label, `turn 2`, score `Claude 1 · 0 ChatGPT`, elapsed time at right |
| 2 | 44 px | SVG court, `viewBox="0 0 320 44"` |
| 3 | 20 px | status sentence: "Claude is writing · reading lib/ui.js" |

SVG parts:
- paddles: 4 by 18 rounded rects at x=6 and x=310
- net: dashed line at x=160
- ball: circle r=3.5, inside a group for x motion with an inner group for y motion
- extra paddles for plan mode, created from the players list

Colors are CSS variables: player colors from the table above, court `#8a8a8a` at 40% opacity, text `currentColor`. Use `prefers-color-scheme` for the light variants.

### Animation
Set `data-state` on the root: `serve`, `return`, `tool`, `limit`, `image`, `plan`, `point`, `done`, `error`, `stale`.

```css
.ball-x{animation:serve-x 3.2s infinite}
.ball-y{animation:bob 1s linear infinite alternate}
@keyframes serve-x{
  0%  {transform:translateX(14px); animation-timing-function:cubic-bezier(.25,.6,.6,1)}
  50% {transform:translateX(302px);animation-timing-function:cubic-bezier(.25,.6,.6,1)}
  100%{transform:translateX(14px)}
}
@keyframes bob{from{transform:translateY(10px)}to{transform:translateY(34px)}}
.active.paddle{animation:hit 3.2s infinite}
@keyframes hit{
  0%{transform:translateX(3px)} 6%{transform:translateX(1px)}
  12%,94%{transform:none} 98%{transform:translateX(-2px)} 100%{transform:translateX(3px)}
}
```

| State | Motion |
|---|---|
| return | same as serve, but x from 170 to 302 px and 1.44 s duration, no bob |
| tool | ball parked; three r=1.5 dots slide along y=38, linear, 0.64 s loop |
| limit | ball parked; a 2 px floor bar scales with the time remaining; ball opacity 1 to 0.5 over 2 s ease-in-out |
| image | a clip-path rect wipes left to right in 1.9 s, four times, with rising opacity (0.25, 0.5, 0.75, 1) |
| plan | ball moves between paddle x positions, 0.64 s `cubic-bezier(.65,0,.35,1)`, 0.32 s hold |
| point | one 0.4 s pass with `cubic-bezier(.2,.8,.3,1)`; the scorer's score scales 1 to 1.25 to 1 once |
| done, error, stale | no motion |

### Accessibility
- Row 3 has `role="status" aria-live="polite"`. Update it only on phase change, a point, or completion, never every second.
- The timer and the SVG are `aria-hidden="true"`.
- Under `prefers-reduced-motion: reduce`, set `animation: none` everywhere. The ball sits at the active paddle and the text carries all meaning.
- Text contrast is at least 4.5:1 in both themes. Nothing flashes more than once per event.

### Polling contract (proposed shape for `spar_get_run`)
Request: `{ run_id, since_seq? }`. Response `structuredContent`:

```json
{
  "run_id": "r_123", "seq": 17, "status": "running",
  "phase": "tool", "tool_dir": "in", "turn": 2,
  "active": "claude", "step": "Reading lib/ui.js",
  "players": [{"id":"claude","name":"Claude","color":"orange","state":"busy","points":1}],
  "started_at": 1730000000000, "phase_started_at": 1730000031000,
  "now": 1730000041000, "resume_at": null,
  "last_event": {"kind":"point","by":"codex","seq":15},
  "next_poll_ms": 2000,
  "text": "Turn 2: Claude is reading lib/ui.js (41s). Score Claude 1, ChatGPT 0."
}
```

Rules:
- `content` always contains the `text` string. This is the fallback and what the model reads.
- `seq` only increases. The card ignores responses with an older `seq`.
- The card polls every `next_poll_ms`: 2000 while running, 5000 during a limit. It stops on `done` or `error` and pauses while the document is hidden.
- The timer runs locally from `started_at`, corrected by `now`. Animations loop in CSS; polls only switch state.
- The point flourish plays once per `last_event.seq`.
- On a failed poll, back off to 4 s, then 8 s. After 3 failures, or 3 missed intervals, switch to `stale`: stop motion and show "Last update 20s ago".
- If the host shows the card but does not allow calls from it, the card shows the first result as a still, with no motion.

## 4. Test plan

**Structure for testability:** split `frame(state, tMs, caps) -> string` (pure) from the driver, built as `createRally({ now, setInterval, out, env, columns })`.

**Deterministic snapshots**
- For each animation, across 3 tiers and 3 color modes (none, 256, truecolor), snapshot one full cycle at 80 ms steps with a fake clock. Store with escapes made visible.
- The strips in section 2 are the expected braille output with color off.
- Assert that the frame at `t` equals the frame at `t + cycle`.

**Width and terminal cases**
- For every column count from 10 to 200 and every frame in a cycle, the visible width (ANSI stripped, wide characters counted as 2) is at most `columns - 1`, and there is no `\n`.
- Step text with CJK, emoji, tabs, embedded escape codes, and 500 characters.
- Resize in mid-animation: the next frame uses the new width.
- Non-TTY: output has no `\r` and no `\x1b`, and exactly one line per event.
- NO_COLOR: no `\x1b[...m` anywhere.
- `stop()`, SIGINT and a thrown error all restore the cursor and clear the line.
- `say()` during an animation clears the line first, and the next tick redraws.

**Manual matrix:** Windows Terminal, legacy conhost (expect the blocks tier), VS Code terminal, Terminal.app, iTerm2, GNOME Terminal, tmux, and SSH, each in a dark and a light theme.

**CPU limits**
- 10,000 calls to `frame()` finish in under 1 second (0.1 ms each).
- At most 400 bytes per frame.
- A 60 second run uses under 1% of one core on average. Measure with `process.cpuUsage()` and a loose threshold so the test is not flaky.
- The timer never keeps the process alive.

**Card**
- Feed recorded poll sequences into the HTML in a headless browser.
- Check the state attribute, the live-region text, the stale path, reduced motion (no running animations), and that out-of-order `seq` values are ignored.

## 5. Risks and what to verify first

Verify live, in this order:

1. **Braille rendering.** Check that the ball is bright enough and the same width as a space in the default fonts of Windows Terminal, Terminal.app, VS Code and GNOME Terminal. If it looks faint, make the ball 2 by 3 dots (`⣶`) or switch the default to the blocks tier.
2. **Legacy conhost.** Confirm that the detection rule really selects the blocks tier and that `▏` and `▕` exist in its font.
3. **Light themes.** `COLORFGBG` is often missing. Check that the default palette is acceptable on a white background, since most light-theme users will get it.
4. **Ambiguous-width characters.** In CJK locales some terminals draw block and box characters two cells wide, which breaks the line. The existing code already has this risk. The ascii tier is the escape hatch.
5. **Interleaved output.** If a child process writes to stderr during an animation, lines will tear. Route all writes through one function that clears the line first.
6. **MCP Apps support.** For each of Claude, ChatGPT and Gemini, check whether the card renders, whether it can call `spar_get_run` itself, what height it gets, and whether polling from the card counts against any tool-call limit. Until this is confirmed, ship the text fallback as the main path.
7. **Model polling behavior.** Check that the `text` wording does not cause the chat model to call `spar_get_run` in a tight loop.
8. **Flourish delay.** The flourish adds about 0.5 seconds per turn. Confirm it never delays stdout output or shows in piped runs.

Start by building Serve, Point and the fallbacks. They cover most of the run time and prove the grid, the clock injection and the width logic before the other five are added.
