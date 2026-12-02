import { strict as assert } from "node:assert";
import test from "node:test";
import { teamActivity } from "./team-activity.ts";

const member = (over = {}) => ({
  member_uid: "m1",
  display_name: "Asha",
  is_me: false,
  part_label: null,
  assigned_by: null,
  ...over,
});
const board = (members, submission = {}) => ({
  team: { uid: "t1", name: "Team 1", number: 1 },
  members,
  parts: [],
  submission: { revision: 4, submitted_revision: null, submitted_by: null, ...submission },
});
const texts = (a, b) => teamActivity(a, b).map((e) => e.text);

test("nothing is announced without a board to compare against", () => {
  assert.deepEqual(teamActivity(null, board([member()])), []);
  assert.deepEqual(teamActivity(board([member()]), null), []);
  // A different team is a different session, not a change within one.
  const other = board([member()]);
  other.team = { uid: "t2", name: "Team 2", number: 2 };
  assert.deepEqual(teamActivity(board([member()]), other), []);
});

test("claiming, releasing, finishing and going absent are each announced once", () => {
  assert.deepEqual(texts(board([member()]), board([member({ part_label: "3" })])), [
    "Asha took part 3",
  ]);
  assert.deepEqual(texts(board([member({ part_label: "3" })]), board([member()])), [
    "Asha let go of part 3",
  ]);
  assert.deepEqual(
    texts(
      board([member({ part_label: "3", approved: false })]),
      board([member({ part_label: "3", approved: true })])
    ),
    ["Asha is done"]
  );
  assert.deepEqual(
    texts(
      board([member({ part_label: "3", approved: true })]),
      board([member({ part_label: "3", approved: false })])
    ),
    ["Asha is working on their part again"]
  );
  assert.deepEqual(
    texts(board([member({ part_label: "3" })]), board([member({ part_label: "3", absent: true })])),
    ["Asha was marked absent"]
  );
  // An unchanged board says nothing, which is what most polls are.
  assert.deepEqual(
    texts(board([member({ part_label: "3" })]), board([member({ part_label: "3" })])),
    []
  );
});

test("a server without per-member approvals never reads as a change", () => {
  const without = member({ part_label: "3" });
  assert.deepEqual(texts(board([without]), board([{ ...without }])), []);
  assert.deepEqual(
    texts(board([without]), board([member({ part_label: "3", approved: true })])),
    []
  );
});

test("your own actions are not announced back to you", () => {
  const me = member({ is_me: true });
  assert.deepEqual(texts(board([me]), board([member({ is_me: true, part_label: "1" })])), []);
});

test("sending and judging are team events, announced to everyone", () => {
  assert.deepEqual(
    texts(board([member()]), board([member()], { submitted_revision: 4, submitted_by: "vote" })),
    ["Revision 4 sent for judging"]
  );
  assert.deepEqual(
    texts(
      board([member()]),
      board([member()], { submitted_revision: 4, submitted_by: "deadline" })
    ),
    ["Revision 4 went at the deadline"]
  );
  const judged = board([member()]);
  judged.submission.last_result = {
    revision: 4,
    status: "completed",
    verdict: "AC",
    details: null,
  };
  assert.deepEqual(texts(board([member()]), judged), ["Revision 4 came back accepted"]);
  const failed = board([member()]);
  failed.submission.last_result = {
    revision: 5,
    status: "completed",
    verdict: "WA",
    details: null,
  };
  assert.deepEqual(texts(judged, failed), ["Revision 5 came back WA"]);
  // The same result on a later poll is not news again.
  assert.deepEqual(texts(failed, failed), []);
});

test("a burst is capped so notices cannot cover the editor", () => {
  const before = board([
    member({ member_uid: "a", display_name: "A" }),
    member({ member_uid: "b", display_name: "B" }),
    member({ member_uid: "c", display_name: "C" }),
    member({ member_uid: "d", display_name: "D" }),
  ]);
  const after = board(
    [
      member({ member_uid: "a", display_name: "A", part_label: "1" }),
      member({ member_uid: "b", display_name: "B", part_label: "2" }),
      member({ member_uid: "c", display_name: "C", part_label: "3" }),
      member({ member_uid: "d", display_name: "D", part_label: "4" }),
    ],
    { submitted_revision: 9, submitted_by: "vote" }
  );
  assert.equal(teamActivity(before, after).length, 3);
});

test("a display name cannot grow the notice without bound", () => {
  const long = member({ display_name: "x".repeat(400) });
  const [event] = teamActivity(board([long]), board([{ ...long, part_label: "1" }]));
  assert.ok(event.text.length < 80);
  const blank = member({ display_name: "   " });
  assert.deepEqual(texts(board([blank]), board([{ ...blank, part_label: "1" }])), [
    "A teammate took part 1",
  ]);
});

test("a burst of member changes cannot crowd out a revision sent for judging", () => {
  const before = board(
    ["a", "b", "c", "d"].map((id) => member({ member_uid: id, display_name: id }))
  );
  const after = board(
    ["a", "b", "c", "d"].map((id) => member({ member_uid: id, display_name: id, part_label: "1" })),
    { submitted_revision: 5, submitted_by: "vote" }
  );
  const out = texts(before, after);
  assert.equal(out.length, 3);
  assert.ok(out.includes("Revision 5 sent for judging"));
});
