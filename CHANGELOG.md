# AMS Access 6.0.1

Windows, Linux and macOS. Check the SHA-256 of your installer against the
`SHA256SUMS-*.txt` file for your platform before running it.

On Windows the installer is unsigned, so SmartScreen may show "Windows
protected your PC". Choose **More info**, then **Run anyway**.

6.0.1 updates the privacy policy inside the app. Nothing else changed since
6.0.0: signing in, setup, the contest and proctoring work exactly as before. If
you already have 6.0.0, you can keep using it.

## New in 6.0.1

- The privacy policy now says which photos are sent during a proctored session:
  when you enter or return, about every two minutes while the contest is open,
  with face or phone alerts, and when you finish. 6.0.0 already sent these
  photos; the policy did not say so.
- It also says that there is no continuous recording of your camera, microphone
  or screen, and that team voice goes live to your teammates and is not
  recorded.

# Also in this release: 6.0.0

6.0.0 contains everything in 5.11.0 plus one fix, so upgrading from 5.10.0 or
5.11.0 brings all of it.

## New in 6.0.0

- If your sign-in expires while you Submit or Run, the message now says
  exactly what is saved. When this computer could not save your latest code,
  it names those problems and says so, and after a Submit it confirms that the
  code you submitted is kept. Before, it said your code was saved in every case.

# Also in this release: 5.11.0

This fixes the problems found in a full review of a solo contest round, from
signing in to finishing.

## Your code is safer

- Your newest code is never replaced by an older copy. If AMS Access cannot
  tell which copy is newer (after moving to another computer, a restart, or a
  lost connection), it opens the saved copy and offers yours back with
  **Restore**. Up to three earlier copies are kept for each problem, and
  **Restore** can be undone.
- Your code keeps saving while you are offline and is sent when you are back.
  A long outage no longer makes it lose track of which copy it sent.
- On a shared computer, your saved work belongs to you: the next person's
  sign-in or sign-out never deletes it, and your own sign-out warns you before
  it removes anything unsent.

## Submitting

- A Submit is counted once, even if the connection drops after you press it.
  If the result is unclear, AMS Access says so and pressing Submit again does
  not count twice.
- "Submitted" is shown only when the judge has your submission.
- If you changed your code since an unclear Submit, the button says it will
  send the earlier code again, and tells you when your current code can go.
- Your attempt history stays correct past 200 attempts, and Results says so
  when part of the history could not be loaded.
- An expired sign-in on Submit or Run is checked straight away instead of
  showing a raw error.

## Run and results

- A Run on an interactive problem that waits too long shows "Idleness limit
  exceeded", not a judge failure.
- Results name the failing test, show memory only when it was measured, and
  show language names instead of internal ids.
- A Run whose result the judge no longer has says so, instead of "still
  running" for ever.
- The hint before your first Run says what it will check, including on
  problems with no examples.

## Getting into the contest

- **Resume** takes you straight back in when the server allows it, instead of
  asking for organizer approval.
- Countdowns stay correct after your computer sleeps.
- Each setup problem says what went wrong and what to do next, and check-in
  opens by itself when it is time.
- Archived contests show as ended.
- A solo contest no longer shows a team lobby while it checks the round type,
  and **Help** works on that screen even when the exam server cannot be
  reached. Announcements are shown there too.

## During the exam

- The camera preview attaches reliably, and its status is always true.
- Problem statements keep their Examples and Constraints tabs for many more
  heading styles, and wide tables scroll instead of breaking numbers.
- The starter code of a problem opens correctly, including benchmark problems.
- **Escape** then **Tab** leaves the code editor, and ordinary dialogs close
  with **Escape**. Required notices still stay open until you answer them.
- **Format** tells you when a file is too large or too deeply nested to format.

## Finishing and proctoring

- After **Finish contest**, proctoring stops and nothing more is recorded
  against you. Incidents from before **Finish** are still delivered once, under
  your own session, even if you close AMS Access soon after.
- The finish screen tells you exactly what the server recorded: submitted,
  closed with the contest, or ended by an invigilator.
- The bell says that your computer stays locked until you press **Finish
  contest**, and that AMS Access finishes by itself after 10 minutes.

## For organizers

- One proctoring incident is now recorded once, not two to four times.
- Each incident carries the time it happened, not the time it was uploaded.

Earlier release notes remain on their release pages.
