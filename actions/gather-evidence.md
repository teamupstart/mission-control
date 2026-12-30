# Gather Evidence

Show the next judges that the finished work does what was asked.

## What to do

Judges can't run anything. They see the request, your summary, the diff and the evidence you
attach, so decide first what they can't tell from the diff alone.

For each thing the request asked for, run the check that shows it best and attach the result
with `submit_work`:

- A change people can see: a screenshot of it in the running app, in the state that matters.
- A change in behavior: the last run of the focused test for it, with its command, its output
  and its exit code.
- A bug fix: the check that failed before the fix, passing now.

Give each item a caption that says what it shows. One run can prove several things, so don't
attach one item per test or the log of a whole suite.

If you find a problem on the way, fix it, run the check again, and attach only the last result.

## What not to do

- Do not claim a result you didn't get. If something can't be shown, say what and why in the
  summary.
- Do not commit evidence. Produce it in a gitignored place.
- Do not push, and do not open or update a pull request.
