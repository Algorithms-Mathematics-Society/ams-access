# AMS Access 6.3.1

Windows, Linux and macOS. Check the SHA-256 of your installer against the
`SHA256SUMS-*.txt` file for your platform before running it.

On Windows the installer is unsigned, so SmartScreen may show "Windows
protected your PC". Choose **More info**, then **Run anyway**.

6.3.1 repairs many small things that go wrong only sometimes: on old computers, without a
webcam, on a slow network, or when something is pressed at an unlucky moment. Install it by
hand, as before. The app does not announce it by itself.

On Ubuntu, install all system updates first. If the `.deb` then says that something is
missing, run `sudo apt update && sudo apt --fix-broken install`.

## New in 6.3.1

In the exam:

- Formulas show root signs, long arrows, braces and tall brackets.
- Format and Ctrl+S never change what a program does. For Python the Format button says why
  the code stays as it is.
- The result of Run custom comes into view when the run ends.
- An announcement stays open while you type, until you have closed it.
- The finish window names each problem whose last Submit did not arrive.
- A Submit that arrives after the end says that it was not counted.
- One refused answer of the server no longer closes the exam.
- Your own test cases are there again when the page loads again.
- A problem opens at its title, and again where you left it.

In setup and on Home:

- A computer without a webcam is told so before the exam day, with what to do. An exam that
  your organizer permitted without a camera no longer asks for a face scan.
- A webcam that you plug in is opened without a click. When the webcam you have chosen comes
  back, also at another USB port, the app uses it again.
- The face scan says what is wrong with a picture that is black, too dark or too bright.
- A wrong clock and Remote Desktop are named early, with what to do about them.
- When a contest gets more time, a student who was still in it can enter again.
- An open practice session no longer stands above the real exam.

When you sign in:

- A character that cannot be seen in the login ID does no harm, or is named.
- A corrected character in the password stays where you typed it.
- The privacy, terms and licences pages can be read to the end.

On single systems:

- On a slow computer, the checks of setup wait long enough for its answers, and a problem that
  you had open before comes back at once.
- Windows: the colours are right with older versions of WebView2. The device check is faster.
  The installers name the Windows they need.
- Linux: the screen stays on in an exam without a camera. A second start says who has the
  app open.
- macOS: a full disk says what to do before the exam.

# Also in this release: 6.3.0

## New in 6.3.0

In the exam:

- Run and Submit keep their place. Notices about your code and your submission stand below
  the toolbar and no longer move or cover the buttons.
- Notices about the camera, a second screen or leaving the window stand below the problem
  statement, and no longer lie over the top of the room.
- When you open a problem again, undo, the cursor and your place in the code are back.
- The exam opens when the first problem is complete. Pictures of the other problems arrive
  afterwards, and a problem that still waits for one says so.
- Lists in a problem statement show their numbers and marks.
- The app asks before it deletes a kept copy of your code or a test case with content.
- The problem list says "Saved" and "Not saved" only when it is so.
- The output panel keeps the height you have chosen.
- When you finish, the screen says that your session is over as soon as the server has
  answered. After that the app gives your computer back to you.

In setup and on Home:

- The face scan says when you are too near, too far away or beside the guide.
- Home shows each device check as soon as it has a result, and tests the camera that setup
  will open. "Check again" says when it has checked. A device that nobody has checked is
  called "Not verified on this device" and no longer "Checking".
- The guides are the ones for your own system.
- In a low window the camera picture comes into view.
- Before a team round, a long name stays inside its card.
- The privacy, terms and licences pages can be read in the dark theme.

At the start and when you sign in:

- The start waits for a shorter time on a slow network. The opening plays to its end.
- When your sign-in has ended, the app says why.
- A help request from the sign-in screen carries the app version, the time on your computer
  and the result of your last try. The privacy page names them, and what you enter in the
  form.

On single systems:

- Windows: Alt+Esc stays closed during the exam, also while you write code.
- Linux: the app no longer starts add-ons that are set up for all programs of your account.
  Where an X11 desktop still loads one into the page of the app, the Device screen says so.

# Also in this release: 6.2.3

## New in 6.2.3

- The back and forward buttons of a mouse do nothing in the app. In setup, while you wait
  for the start and in the exam, the screen stays as it is. Use the buttons of the app to go
  to another screen.
- On Windows, Home says "Not allowed in most contests" when it finds a second monitor or a
  remote access program. Setup decides by the contest's rules.
- When the times of the contest cannot be read, the list of steps in setup says "Try again".
- The sign-in help says when something other than the exam server answered, for example a
  Wi-Fi sign-in page.
- Linux: on a system that does not let programs create code while they run, the app starts
  the face and phone checks in the way it did before, so that it still opens.

# Also in this release: 6.2.2

## New in 6.2.2

- Linux: on some versions of WebKitGTK, such as those of Ubuntu 22.04, the exam page could
  end or stand still while the face and phone checks were starting. The app now starts them
  in another way. Loading the checks can take a little longer. The AppImage brings its own
  WebKitGTK, so this was the case with it on every system.
- Linux: if the page of the app ends all the same, it is loaded again. A page that stands
  still is loaded again after about a minute. In the exam, the code saved on this computer
  is there again and the exam stays locked. During setup, you begin setup again. If it
  happens several times in a short time, a notice with a button opens the page again.
- Linux: the `.deb` asks for WebKitGTK 2.40 or newer. Ubuntu 22.04 gets it with the system
  updates. Before, the app could be installed without it and then did not start.
- A press on the problem that is already open keeps the language you have chosen.
- When a saved copy of your code may not have arrived, the code is sent again.
- A Wi-Fi sign-in page is no longer taken for the exam server. Signing in then tells you to
  check the network of this computer.
- The hints of the problem list open beside it. They no longer cover the next problem, and
  the hint of the arrow closes when the pointer leaves.

# Also in this release: 6.2.1

## New in 6.2.1

- When the camera or the face check fails, setup says so once, at the top, with the
  reason and what you can do next.
- The last step of setup lists what is ready and what is left. "Must fix" stands only
  where you have something to fix. When a contest has ended or moved, it says "Cannot
  continue".
- Home says "Must fix" for a check that setup would refuse, and "Warning" for the rest.
  It says that your device can enter only when nothing is left to fix.
- When you can go back into a contest, "Resume" is the main button on Home.
- An exam password that you paste as a whole, or that a password manager fills in, is
  kept as it is.
- The results page shows its colours and its code font again.
- Setup says "invigilator" for the person who can help you.

# Also in this release: 6.2.0

## New in 6.2.0

- A Run that passes no longer says "Accepted". It says that the samples or your own
  tests passed, and that a run is not a submission.
- The Submit button says what happened. "Submit again" means that nobody knows yet
  whether your code arrived; pressing it again does not count twice. "Submitted" means
  that it arrived, and stays until you change the code. "Submit Failed" is only shown
  when the submission failed.
- The new Access logo, in the app and as its icon.

# Also in this release: 6.1.2

## New in 6.1.2

- When the exam server cannot be reached, you can go on writing. A line above the
  editor says that your code is kept on this computer, when to submit, and to ask an
  invigilator if it lasts.
- When the server refuses one saved draft, the other problems are still saved.
- A correction of the problem text that comes while the exam loads is shown.
- A camera that stops sending pictures is called that. You are no longer asked to
  change your position.
- A camera that another program was using is tried again by itself.
- Photos that are due while you have no connection are kept until the app closes, up
  to six of them, and sent when the connection is back.
- When staff let you continue without a camera, or past another check, it works
  while you wait at that step. You do not have to start again.
- The picture of the face check is no longer written to your disk, and pictures that
  older versions left there are removed.
- Leaving the exam once is one entry for the staff, with the time at which it
  happened, in the same way on Windows, Linux and macOS.
- Several repairs in the protection of the exam and of the app's own updates.

# Also in this release: 6.1.1

## New in 6.1.1

- If another program gets in front of the exam, the exam comes back by itself, on
  Windows, on a Mac, and on Linux with GNOME, the desktop of Ubuntu and Fedora.
  The other program may be minimised or hidden. It keeps running, and nothing in
  it is lost.
- Linux: the app no longer closes when the camera starts, and the picture comes
  back after you switch the camera off and on.
- Linux: the check for phones works. It did not run there before.
- Linux with GNOME: the overview of open windows closes when a swipe opens it
  during the exam.
- Windows: recording with the Game Bar is switched off during the exam without
  administrator rights too, and switched back afterwards.
- A camera that hangs is noticed, and you are told.
- The photo at the start is sent again when it did not arrive, and a restart does
  not replace earlier photos.
- Time with your camera switched off no longer counts as time away.
- The name in the header is smaller.

## Corrected in the notes of 6.1.0

- After a restart during a contest you come to the home page and choose **Resume**.
  The notes said that you go straight back.
- The notes said that gestures that leave the exam stay off. On Linux and in the
  normal Windows app they did not.

# Also in this release: 6.1.0

## Before the exam

- Setup names the programs that are still open and asks you to save your work
  and close them.
- Setup tells you before the exam starts if this computer or this network will
  not work with the exam, and what to change: a missing or damaged WebView2, a
  Windows Firewall that is off, a disk that is full.
- You can sign in with the email address you registered with and a one-time
  code, where your organizer has switched this on. Sign-in name and password
  always keep working.
- If a contest is already running and your app or computer restarts, you come to
  the home page, and **Resume** takes you back into it.

## During the exam

- Touchpads work as usual for pointing, clicking, dragging and scrolling with
  two fingers. On Linux the app offers to switch on a touchpad that is off.
- On a Mac the page reacts to the pointer and to the keyboard again right after
  the window goes to full screen or comes back from it.
- Your work is kept and sent also when the disk of your computer is full.
- The network protection starts again by itself when something on the computer
  resets it, follows a change of Wi-Fi, and works on networks with IPv6.
- Contests with partial scores show your best score for each problem and the
  real scoring rules of that contest.
- The camera check no longer says that nobody is there when you bend over your
  paper to write. Blank scratch paper is fine where your organizer allows it.
- What you copied in the exam stays yours for the whole session. Examples from the
  built-in reference can be pasted into the editor too.
- Prices and other text with a dollar sign are shown correctly next to formulas.
- Menus and tooltips open where they belong on older Macs, and the hints name
  the keys of your own system.

## After the exam

- Your computer gets its network, shortcuts, Dock and menu bar back, also after
  a crash, a slow shutdown or a lost desktop session.
- Before you finish, your last edits are saved, and the finish screen says where
  your code is.

## What staff see

- Staff are told which known programs were open, whether another window lay over
  the exam, whether a second screen was connected or the screen was shared, and
  when the app was not in front. One thing is told once, with its start and end.
- When something could not be checked, staff read that too, instead of nothing.
- Names of programs that help people with a disability are never passed on.
- A program that is made to stay hidden on the screen has to be closed before
  the exam. Staff can let a candidate in when that is a mistake.

## Where it runs

- macOS 12 and newer. macOS 12 and early macOS 13 no longer fail to load the app.
- Windows 10 and 11, 64 bit.
- Linux as `.deb`, `.rpm` and AppImage. The AppImage no longer keeps you waiting
  after sign-in. As before, it needs FUSE (`fuse3`), which most desktops have.
