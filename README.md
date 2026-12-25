# Y/N Auto-Continue

A SillyTavern extension that lets the model decide whether the chat should keep going.

## How it works

1. At the end of every reply, the model is asked to finish with one line:
   - `y` means "send me another message, I want to continue"
   - `n` means "I'm finished"
2. When the reply ends with `y`, the extension presses send with an empty box (the same action as pressing Enter).
   That continues the chat.
3. The marker is removed from the saved reply, so it does not show in the chat.
4. The marker is removed from earlier messages in later prompts, so the model does not see its own y/n.
5. Consecutive automatic continues are capped (default 5). Sending a message yourself resets the count.

## Install

1. Copy the `st-yn-autocontinue` folder into `SillyTavern/public/scripts/extensions/third-party/`.
2. Reload SillyTavern and open **Extensions** to find **Y/N Auto-Continue**.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| Enable | on | Master switch. Off means nothing is injected, stripped or continued. |
| Ask the model for y/n and continue on y | on | Adds the instruction and acts on `y`. Off keeps only the stripping. |
| Remove the marker from displayed replies | on | Hides the trailing marker in saved and displayed messages. |
| Also remove an n marker | on | If off, a trailing `n` stays visible. Prompts still have it removed. |
| Max auto-continues in a row | 5 | Stops after this many automatic continues until you send a message. |
| Delay before continuing | 1200 ms | Pause between the reply and the automatic send. |

Other controls: **Show instruction** shows the exact text sent to the model, and **Reset chain counter** clears the count.
The slash command `/yn-chain-reset` does the same.

## Notes

- Only a single standalone `y` or `n` at the very end of a reply counts, so words such as "yes" are not affected.
- Automatic continue works only after a normal reply or a continue. Swipes and quiet generations never trigger it.
- If you start typing in the box before the delay ends, the automatic continue is skipped.
- Pressing stop cancels a pending continue.
