---
name: charger-question
description: Add a question that an iCharger shows on its screen (status 11, "Waiting for an answer") to the Live tab, so that it can be answered over USB. Use when someone reports a question number, an unknown question, or status 11.
---

# Add a question of the charger

Over USB the charger gives only the number of a question, not its text. Each number has to be matched once with what the screen shows.
Background: `docs/usb.md`, "Questions of the charger".

## What the person does
1. Connect the page and open the Live tab. Start the program on the page or on the charger.
2. When the charger asks something, the page shows "The charger is asking" with a small number, "No. 18".
3. Before answering, note:
   - the number on the page;
   - the exact text on the charger's screen, or a photo, with the default answer;
   - model and firmware, program, battery type and cells, and whether the balance lead was connected;
   - which channel, and what the other channel was doing.
4. Tick that the question was read, answer with Yes or No on the page (or on the charger), and note what the answer did: which status followed,
   and whether current flowed. The page keeps the number of an unknown question after the answer.

If any of these is missing, ask for it. Never guess the text for a number.

## What to change
1. `QUESTION` in `src/core/live.ts`: the number and one or two short sentences: what is asked, and what Yes does.
   Once listed, the answers need no tick any more. If Yes overrides a protection, say so in the text, or leave the question out and
   explain it in `docs/usb.md`: the page then keeps asking the person to read it on the charger first.
2. `showQuestion()` in `web/main.ts` adds a line about the number of cells, which fits question 18. Make that line depend on the number
   when another question is added.
3. `docs/usb.md`: number, exact text, model, firmware, date, and what was not tried.
4. Add it to the table below.
5. Run `npm run typecheck`, `npm test` and `npm run build`.

## Trying the answer on a real charger
- Only with the person at the charger and their clear yes: Yes can start a charge or discharge.
- Only one program may use the USB connection. Close the page before running a script, or the answers get mixed up.
- Reports whose second byte is 0x10 are the charger's own log lines from a running channel. Answers have 0x30.
- Only the lower twelve bits of register 57 are the number: 0x7012 on channel 2 was question 18. It counts only at status 11. Read it again right before answering, as `answerQuestion()` does.

## Known so far
| No. | On the screen | Seen on | Yes | No |
|---|---|---|---|---|
| 18 | Check Cells: User Set 01S, Auto Check 01-02S. Yes can run by user set | DX8 1.19, storage, 1S LiPo, no balance lead | runs with the cells set in the memory | worked; which status followed was not noted |
