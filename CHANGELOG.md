# AMS Access 5.9.0

Windows, Linux and macOS. Check the SHA-256 of your installer against the
`SHA256SUMS-*.txt` file for your platform before running it.

This release also carries everything from 5.8.0, which was never published, so
upgrading from 5.7.0 brings both sets of changes.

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
