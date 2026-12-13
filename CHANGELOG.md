# AMS Access 5.10.0

Windows, Linux and macOS. Check the SHA-256 of your installer against the
`SHA256SUMS-*.txt` file for your platform before running it.

On Windows the installer is unsigned, so SmartScreen may show "Windows
protected your PC". Choose **More info**, then **Run anyway**.

This release also carries everything from 5.9.0 and 5.8.0, neither of which
was published, so upgrading from 5.7.0 brings all of it. What changed since
5.9.0 comes first; the 5.9.0 notes follow under "Also in this release: 5.9.0".

## Microphone during the exam

- If your microphone is unplugged or stops working, AMS Access now notices and
  reopens it by itself when it is available again, without restarting your
  camera. It never asks for microphone permission you have not already given.
  It comes back on only if it was on when it was lost.
- While the microphone is lost, its button reads **Retry microphone** and the
  camera preview shows "Mic issue".
- On Windows and Linux, the microphone can no longer be switched on, or
  reported as on, when it is unplugged or access was denied. macOS already
  worked this way.
- In Settings on the home screen, the microphone reads **Paused** instead of
  **Listening** while it is connected but no sound is reaching AMS Access, for
  example when the system has paused capture or another app has taken the
  microphone.

## Team voice

- **Choosing a microphone.** On Windows, picking a microphone in team voice
  now switches the call to it; before, the call kept using the system default.
  Your choice is kept if the call reconnects. On macOS, choosing a named
  microphone for team voice is not offered yet: the list shows only **System
  default**.
- **Choosing speakers.** Where team voice lets you choose speakers (Windows),
  changing them no longer leaves some teammates on the old device and some on
  the new one. If the change fails, teammates go
  back to the speakers they were on. If even that cannot be confirmed,
  playback pauses rather than playing team audio through a device you did not
  choose, and a **Retry audio output** button appears. A teammate who joins or
  reconnects is played on your chosen speakers, not the system default.
- **Retrying playback.** **Retry audio playback** and **Retry audio output**
  now say whether the speakers did not respond or playback is still blocked.
  Clicking Retry several times no longer queues up repeated attempts.
- **Volume.** A teammate's volume, including fully off, is kept when they or
  you reconnect. On Linux, a volume the app could not apply yet is shown as
  pending or refused, and a refused volume change no longer drops that
  teammate from the call.
- **Linux voice check.** If the voice check cannot finish, a **Retry voice
  check** button runs it again without leaving the contest. If voice is not
  supported on that computer, it says to ask your organizer. The check runs
  again after you sign in again, so it no longer stays on "Checking voice…".
  The call also says that Linux voice uses the system microphone and speakers.
- **Leaving a call.** After you leave, "You left team voice" stays on screen.
  A speaker change that was still in progress when you left can no longer
  replace that message or leave the call stuck.

## macOS setup

- On the camera and microphone steps, if you denied access, allow it in
  System Settings and then choose **Quit & reopen AMS Access**. macOS only
  applies the change after a restart. Setup is released before the app
  restarts; if it cannot safely reopen, it says so and points you to **Exit
  setup** or **Close app**.
- The microphone step shows the System Settings advice only when access was
  actually denied. Other problems show their own message.
- The keyboard permission step shows the current result as soon as macOS
  answers, instead of staying on old instructions.

## Sleep and wake on macOS

- When a Mac sleeps during an exam, the report to organizers is sent after it
  wakes. A stalled connection can no longer hold it up: each try gives up
  after 10 seconds and is tried again, for up to about two minutes while
  Wi-Fi rejoins. This continues even if exam time runs out in the meantime,
  as long as AMS Access stays on the contest screen and you stay signed in.
- If AMS Access cannot set up sleep and wake detection, it tries once more.
  If that also fails, the proctoring log now records that sleep monitoring is
  unavailable, instead of failing silently.

## Judge panel and problem fixes

- The language menu no longer shows a time limit of "0 s" when a limit is
  unknown; it shows the language name alone. Time limits under the statement
  are always written as a plain number of seconds.
- A problem whose judging details are incomplete no longer breaks the problem
  pane. Every valid language is still offered.
- IOI points are shown to at most two decimal places and never rounded up, so
  99.995 shows as 99.99. A score below 0.01 reads "less than 0.01 points", and
  one point reads "1 point".
- In the Judge panel, the first measurement on a problem is no longer labelled
  as a re-measurement, and a best time slower than the starter is shown as a
  warning, not a success.
- The measurement history no longer jumps back to page 1 every few seconds
  while a run is queued, and a finished measurement no longer flips back to
  "Queued".
- In team rounds, when the project fails as a whole, the banner names the
  first three failing checks and how many more there are, instead of listing
  every one.

# Also in this release: 5.9.0

## Benchmarked rounds

Some contests are scored on how fast your program runs, not only on whether it
is correct. In one of those, a **Judge** button replaces **Team** in the top bar.

- **Run** checks your program against the sample tests. It is never timed, and
  you can use it as often as you like.
- **Submit** runs the full hidden tests. If they all pass, your program is then
  timed on a dedicated machine, on a hidden input much larger than the samples.
- The Judge panel shows your own measurements: how many times faster than the
  starter code you are, the starter's own time beside yours, the spread of the
  measurement, and a flamegraph of where the time actually goes. The trend chart
  draws the starter as a dashed line.
- Timings queue rather than share a machine, because two measurements taken at
  once are not comparable. A measurement takes under a minute; while it is
  waiting the panel says so.
- A measurement can be rejected if your output does not match the starter's on
  the hidden input. This is possible even when every test passed: the benchmark
  input is far larger, and a shortcut that holds for small cases may not hold
  there. The panel says where the two diverged.

You only ever see your own measurements.

## Competitive programming problems

Contests can now include Polygon problems judged in the ICPC or IOI style.

- A **Judging** section under the statement shows how input reaches your program
  (standard input or a named file), the time limit for each language you may use,
  and, on IOI problems, the subtask table with points.
- **Interactive problems** say so, with a reminder to flush output after every
  line. Custom input on an interactive problem is given to the judge's
  interactor.
- The language menu offers only the languages the contest allows, each with its
  own time limit. **Java 21** and **PyPy 3** are available alongside C++, C and
  Python.
- Statement images are shown inline.
- A submission's result names the first failing test, as in "Wrong answer on
  test 7", and on IOI problems shows the points earned. Idleness limit exceeded
  is reported as its own verdict.

Existing contests are unchanged.

Earlier release notes remain on their release pages.
