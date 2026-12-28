# SplitDeck · New robots

- Done. Two new hosts instead of the first robot: Roadie, with real arms and hands, and the Tape machine, with turning reels. The button next to the host goes round: hood, Roadie, Tape machine. Whoever had the first robot now gets Roadie.
- Done. The lamp stands still in the room (left, above). When a robot turns, his metal turns under it, so the shine moves the right way. Each picture has a second one that says which way every spot of metal faces. The light is worked out on the graphics card (WebGL).
- Done. The hands follow the mood: thumbs up for good news, facepalm for the same error again, open hands for confused, rock for music, wave at the start, and open hands while talking. No hands next to an error.
- Done. Warm eyes and mouth, like lit radio tubes. The hood keeps his own colours.
- Done. Without a graphics card, or on a slow computer, he keeps moving but his light stays still. Calm mode: nothing moves.
- Pictures by GPT. The forearm, the elbow and the upper arm are made from the metal in the hand pictures. All robot files together are smaller than the first robot.

# SplitDeck · Clean-up before 1.0

- Done. More menu in small groups with one loud button, and everything fits on a phone.
- Done. Punk has one corner everywhere. About 35 pieces still had round shapes and colours from the other look.
- Done. A new project starts with a hello from the host and three start buttons. They fill the message box. They never send.
- Done. Plain words instead of robot words, in the menus, the Control room and the new project window.
- Done. List shows the host summary once, under the three lanes. On a phone it stays inside the one lane.
- Done. In Focus the host stands next to the answer and says it.
- Done. Live has a loop pedal instead of a plain button. The ring fills while I speak (full after one minute), the red light follows my voice, the switch goes down.
- The pedal is made from the metal in Roadie's hand picture. His arms use the same, cleaner metal now.

# SplitDeck · Start, hands and robot voice

- Done. A shortcut on the desktop and in the Start menu (`"Start SplitDeck.ps1" -Shortcut` makes it). It starts SplitDeck, or shows the window that is already open. The window always comes to the front.
- Done. After an update the open window loads the new files when it comes to the front. Not while an AI works or a message is half written: then it only says so.
- Done. The hands follow the words he says: hello, done, sorry, not sure, music. No thumbs up in a sentence with "not" or "failed".
- Done. The robots move smoother: all parts are lit in one go on the graphics card.
- Done. Live has 13 dot patterns. Each turn gets a new one. Still the same meaning: in = I speak, round = thinking, out = the answer.
- Done. The robots have their own voice: the same speaker in another mood, through an old metal speaker. Roadie is deep, the Tape machine sounds like an old radio. Switch and test button in Settings, Voice and sound. The hood and the coach sound as before.
- Done. No sad face for a blink at the start. The page waits for the project before it shows the hello page and the host, and the picture he starts with has a calm face.
- Optional: `ELEVENLABS_ROBOT_VOICE_ID` in `.env` gives the robots a completely different voice.

# SplitDeck · Secrets in the merge review

- Codex reviewed how passwords in code are hidden before another AI reads it. Five of its ten checks failed. All five are fixed.
- Done. A small reader follows where each text really starts and ends, instead of a rule that guessed. It hides the value and shows the code around it.
- Done. Also hidden now: a password on the next line after an open bracket, after `or`, `:=` and `+=`, in `config["password"]`, and in most JavaScript backtick texts.
- Codex checked again: all ten old cases pass, four of ten new layouts did not. All four are fixed.
- Done. A second net for Python files (`app/python_values.py`): Python itself reads the file and says where the value is, so the layout does not matter. The old version of a changed file is read the same way.
- Tried with random layouts: about 35,000 valid ones, none showed the value.
- Known limits: a password inside an unknown call, such as `make("...")`, and a JavaScript backtick text over several lines or inside another one.

# SplitDeck · README for 1.0

- Gemini wrote the first version, Claude checked every sentence against the code. Corrected: how undo works, a panel that is gone, the missing install step, and what it can not do.
- Done. A logo for GitHub (`docs/logo.svg`) that can be read on white and on dark pages. The normal wordmark is almost invisible on white.
- Done. `SPLITDECK_NOTES` chooses the notes folder for Sources, so somebody else can use it too.

# SplitDeck · Licence

- Done. MIT for the code (`LICENSE`). The hosts, the logo, the pictures and the name stay mine (`LICENSE-ARTWORK.md`). Every font has its own licence file, a test checks it.
- Done. `.env.example` also has a place for the voice of the hood and the coach, so somebody else can use their own.

# SplitDeck · Demo

- Codex built the demo (`demo/`, `Start SplitDeck demo.bat`), see `PROGRESS-demo.md`. Claude checked it, read all of its code and played the story.
- Changed by Claude: another port when 8766 is taken, no worried host after "Start again", and everything fits in a 720p video.
- "Calm mode moves" on Windows was the test, not the host: he may change his face once, for example when a mood ends. The test waits for that now and still finds real movement.
- The progress notes moved to `docs/progress`.
- After my first try: the host was tiny in a narrow window, now he takes the room that is left. The demo also has a Voice button. It is off at first and uses only the free offline voice of the computer.

# SplitDeck · Found while filming the 1.0 video

- Done. Gemini stopped in the middle of a build, because it wanted to run a command and that is blocked. It is now told before the work to use only its file tools. If it still happens, the message says so in plain words. The tip to switch the permission checks off is never shown.
- Done. Live said "Please allow the microphone" for a second, although it was allowed. Now it says that the microphone is starting, and asks only when there is no permission yet.
- Done. The speech model knows the name "Roadie". It heard "Rodi".
- Done. The demo got stuck when it was open in two tabs. Now it catches up with the other tab, and "Start again" always works.

# SplitDeck · Ready to go public

- Done. Two screenshots in the README, taken from the 1.0 video. The video itself is added on GitHub, so that it plays there.
- Done. The public repo got a clean copy of the history. All commits, titles and dates are the same.
