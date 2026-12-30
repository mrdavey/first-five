# Run and review a portable test

Start the [local controller](setup.md) and choose **Portable test**. The standard controller still starts with adaptive progression. Portable tests skip demonstrations and shared learning.

1. Enter the game URL and a build label. Mark shared server progress if the game keeps progress outside a fresh browser session.
2. Choose **Import test** for a TestSpec v1 JSON file or **Edit test** to adapt the [example](../examples/beacon.test.json). Use exact screen captions for the milestones. Set `visibleText` if the caption differs from the description. See the [test format](portable.md) for prerequisites, hints, failure captions and start cues.
3. Review the evaluator question and player instructions. An independent player gets a neutral goal. Adding a `playerBrief` makes the test directed. **Preview test** shows the exact file before download. You can save it without starting play.
4. Select the condition. Alternating runs use the same play count for each condition. Five plays per condition means ten plays total. **Play limits** controls startup, play time, decisions, inputs and concurrency.
5. Review both sharing permissions and choose **Start playtest**. New portable tests start with both off. Cloud play requires both text and frame permission. Portable results come from recorded evidence. The standard controller also has a text setting under **Frame sharing**. Turning off frames alone still permits cloud text analysis there. Turning off text also disables cloud planning, follow-ups and reporting.

**Stop** saves partial evidence. **Metrics** shows model and local activity, remaining limits at the latest checkpoint, hint delivery and stop reasons. The controller can show a recorded action even when its video is missing.

## Check input timing

Open **Metrics** and expand **Input timing by source**. The median and 95th percentile measure elapsed time from the screenshot to the first applied input of each scored decision. The table separates local rules, actual model names and play modes. A review can include an earlier selection request. Its total is not the provider’s own response time. Stale actions, waits and repeated inputs do not create samples.

## Read the results

Each condition shows verified successes over assigned plays, confirmed effects over plays with an eligible input, and median elapsed time among successes. Times start at the first usable frame or the configured start cue. A missing cue alone does not establish a defect. A player can lose a round and still reach a milestone.

Expand a milestone and choose a play. Use Tab and Enter to open a citation, then **Go to input**, **Back 2 s** or **Forward 2 s** to seek the recording. Recording offsets can differ from elapsed play time. A missing recording leaves available frames and text in place.

**Preview results** checks the saved evidence and shows the exact JSON file before download. It omits the target URL and media. You can download individual recordings and frames from an action. Keep those files private until you have reviewed them. The standard playtest's raw run JSON is a local diagnostic file and can include private data.

Choose **Retest** to keep the test and settings, then enter a new target or build label. Starting creates a new request. Editing the definition creates an untested revision and leaves earlier results intact. Compare runs only after checking the build identity, conditions, budgets, viewport and player settings.

## Standard playtest

Enter the game URL and choose **Start playtest** for automatic discovery. Choose **Demonstrate play** to teach controls first. Expand **Test settings** to set limits and hints. Check **Frame sharing** before starting. The summary shows separate choices for frames and text. The header switches between standard and portable tests and opens saved runs.

During adaptive discovery without hints or a demonstration, the player can wait briefly and then try up to four different controls shown by the game. The recording keeps the wait and each input with its own before and after frames. The player compares motion during each input with motion during the wait. It leaves out keys that only reproduced automatic motion.

During scored play, a matching timed prompt or a visible target can trigger a learned control locally. The player checks the next frame after each input and returns to the visual model after at most two local steps. A vanished or expired prompt can leave a stale action in the recording. The game receives no input for that action.

The controller loads its illustration and [Geist font](../src/controller/Geist-LICENSE.txt) locally. On small screens, the artwork sits above the form so the URL field and actions can use the full width.
