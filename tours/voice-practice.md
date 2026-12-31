# Practice voice

## Say the name first
<!-- stage: address -->

{agent} is a practice agent. It runs no model, so nothing you say here costs tokens. First check how voice listens, below: Always-on hears you whenever voice is unmuted, and Push-to-talk hears you while you hold its key. Then start every message with the name of the agent it is for, and say the message. A confirmation card appears in the corner and counts down before it sends.

- **Say:** {agent}, hello <!-- kind: speech --> <!-- wake: required -->

## Cancel before it sends
<!-- stage: cancel -->

Every message waits for the cancel window before it goes. Say a message to {agent}, then say "cancel" while its card is still counting down. Nothing is sent.

- **Say:** {agent}, test <!-- kind: speech --> <!-- mode: always-on --> <!-- wake: required -->
- **Then say:** cancel <!-- kind: speech --> <!-- mode: always-on -->
- **Hold {hotkey} and say:** {agent}, test <!-- kind: speech --> <!-- mode: push-to-talk -->
- **Release:** {hotkey} <!-- kind: action --> <!-- mode: push-to-talk -->
- **Press {hotkey} again and say:** cancel <!-- kind: speech --> <!-- mode: push-to-talk -->
- **Release it:** before the card sends <!-- kind: action --> <!-- mode: push-to-talk -->

## Focus, then dictate
<!-- stage: focus -->

Focus opens an agent's conversation and puts the caret in its message box, so what you say next is typed there instead of sent. "Switch to" and "swap to" work too. Speak a short draft once the box has the caret, then send it: press Enter, or choose Send.

- **Say:** focus {agent} <!-- kind: speech -->
- **Then say:** any short draft <!-- kind: speech --> <!-- wake: spoken -->
- **Then send:** press Enter, or choose Send <!-- kind: action -->

## Hear the answer
<!-- stage: reply -->

Ask {agent} a question and ask for the answer aloud. Its answer appears below. With Direct answers and Speak replies aloud on in Settings > Voice, you also hear it in {agent}'s own voice.

- **Say:** {agent}, what time is it on the moon? Answer aloud. <!-- kind: speech --> <!-- wake: required -->

## Rescue a lost message
<!-- stage: resend -->

{absent} has stopped, so a message to {absent} reaches nobody. Say one anyway, then send the same words to {agent} without saying them again.

- **Say:** {absent}, check the build <!-- kind: speech --> <!-- wake: required -->
- **Then say:** send that to {agent} <!-- kind: speech --> <!-- wake: required -->

## See what voice heard
<!-- stage: heard -->

When voice mishears, Recently heard shows the words it heard, who it matched and why it decided what it did. It is shown below: find the message {absent} never received and the resend that carried it to {agent}. Day to day it lives in Settings > Voice > Recently heard. Choose I found it to go on.

## Two messages in one breath
<!-- stage: separator -->

In Always-on listening, the separator word ends one message and starts the next without a pause. Each part gets its own card. In Push-to-talk the separator is an ordinary word, so choose Next to skip this step there.

- **Say:** {agent}, one, {separator}, {agent}, two <!-- kind: speech --> <!-- wake: required -->

## Answer a question
<!-- stage: question -->

Ask {agent} to ask you something. Its question opens in the inbox, already selected. Answer it there: say the option, or choose it and submit. Once {agent} has your answer, practice goes on to the last step.

- **Say:** {agent}, ask me a question <!-- kind: speech --> <!-- wake: required -->
- **Then say:** option B <!-- kind: speech -->

## Make it yours
<!-- stage: settings -->

Settings > Voice holds the cancel window, Always-on or Push-to-talk, the separator word and spoken replies. Give a session a call sign in Dispatch > Advanced to talk to it by name. Say “Inbox” on its own to open your Inbox. That word is reserved for the command. Finish closes the practice agents.
