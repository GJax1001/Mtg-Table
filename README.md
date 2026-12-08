# The Table: local multiplayer Magic

A shared battlefield for playing Magic with people on the same Wi‑Fi. The players enforce the rules. The site takes care of the tedious parts: shuffling, library handling, tokens, counters, life totals and the log.

## Running it

1. Install **Node.js 18 or newer** from nodejs.org (only the computer hosting the game needs it).
2. Open a terminal in this folder and run:
   ```
   npm install
   npm start
   ```
3. Open `http://localhost:3000`, type your name and press **Create a match**. You get a 5-letter **match code** and a **Copy invite link** button in the lobby.
   - Friends on the same Wi‑Fi can open `http://<your computer's address>:3000` (the terminal prints it) and type the code.
   - To play over the internet instead, put it online with Render. See **DEPLOY.md**.
4. Everyone lands in the **lobby**. There, each player:
   - drags their circle around the room
   - chats on the right (messages also pop up as speech bubbles)
   - chooses a commander with **Choose commander**, either from the deck library or by importing an Archidekt link or pasted list

   Their circle then shows their commander's art.
5. Once every connected player is ready, the host (whoever created the match) presses **Start match**. If the host drops out, the next player in seat order takes over hosting until they're back.

If you run into "running scripts is disabled" in PowerShell, use `npm.cmd install` and `npm.cmd start` instead.

The first time the host runs it, Windows or macOS may ask whether Node can accept network connections. Allow it on private networks.

Card data comes from Scryfall through the server, and each player's browser loads card images straight from Scryfall. If Scryfall can't be reached, cards still work but show as text.

Matches are saved to `data/matches.json`. Refreshing your browser keeps your seat: type your name again, and the code is filled in from the link. Several matches can run at once, each with its own code. Matches nobody has touched for 6 hours are removed. The deck library (`data/decks.json`) is shared by every match on the server. To start completely fresh, stop the server and delete the `data` folder.

To test several players on one computer, add `&seat=2`, `&seat=3` and so on to the invite link in extra tabs.

## Starting a match

- Every deck is shuffled once. A random player goes first, and turns go round in seat order, which is the order people joined.
- Each player sees their **opening hand** over a dimmed battlefield:
  - **Mulligan (N)** puts the whole hand on the bottom and shows the next 7 cards of the same shuffled deck. You can mulligan up to 7 times.
  - Drag cards (or click them) into **Bottom of library**, and back out again if you change your mind. Nothing actually moves until you press **Play hand**.
  - **Play hand** checks that exactly N−1 cards are in the bottom pile (your first mulligan is free), then takes you to the battlefield.
- **New Turn** glows for whoever is next.
- The host can end the match and return everyone to the lobby from **Deck → Table**.

## Deck library

The library is a shared shelf of decks that everyone can browse, add to and use. Open it with **Deck library** in the lobby, or **Deck** during a match.

- Decks you import with **Also save to the library** ticked (the default) are added automatically.
- **Update** re-downloads an Archidekt deck after you've edited it on Archidekt.
- Only the host can remove decks.
- Decks in the library load almost instantly after the first time.

The library is stored in `data/decks.json`. Ending a match doesn't touch it. Archidekt links only work for **public** decks. If a link fails, the text export (Archidekt → Export → Text) always works.

## Controls

**Mouse**

| Do this | How |
|---|---|
| Play a card from your hand | Click it. Lands go to the bottom row, then artifacts, enchantments, and creatures at the top; instants and sorceries go in any free space. |
| Read a card (only on your screen) | Hold the mouse button on it |
| Tap / untap | Click |
| Move | Drag |
| Select several | Ctrl+click, or drag across empty battlefield |
| Attach an aura or equipment | Drag it onto a card, pause until the preview appears, then drop |
| Give a card or token to another player | Drag it into their section |
| Look at one player's field up close | Hold on empty space in their section (double-click to pin, Esc to unpin) |
| Everything else | Right-click a card, your library, or empty battlefield |

**Keys** (these act on the card under your mouse, the whole selection if that card is selected, or the top card of the pile under your mouse)

| Key | Does |
|---|---|
| Ctrl+Z | Undo your last action. This only works if nobody else has acted since. |
| N | New turn |
| D | Draw a card |
| G / E | To graveyard / exile (over your library: mill or exile the top card) |
| K / L | Top / bottom of library |
| X | Shuffle into library (over your library: shuffle it) |
| C | Token copy |

## Right-click menus

- **A card in hand, graveyard, exile, command zone or a library window:**
  - Play as → Normal / Tapped / Face down
  - Move to → Hand, Graveyard, Exile, Command zone, or Library (top, bottom, X from the top, shuffle in)
  - On a commander: a commander tax counter, which also shows on the card in the command zone
- **Your library:**
  - Draw, Draw X, Draw random
  - Search: closing the window shuffles your library
  - Peek at top X / bottom X
  - Reveal top card, Mill X, Shuffle
- **Empty battlefield:** Tap all, Untap all, Add token, Add a generic counter.
- **A card on the battlefield:**
  - Tap, Move to, Card actions
  - Add counters: a grid of common counters plus a custom name. Counters already on the card are listed underneath with − / + / remove.
  - Add/subtract power, toughness or +X/+X, each with a clear button

## Ending a match

When your life hits 0, a ☠ button appears next to it. Clicking it blacks out your battlefield; Ctrl+Z undoes it if it was a mistake. Resigning from the Menu does the same. When only one player is left (in matches of two or more), everyone sees the winner's commander and "[name] wins". The host's **Return to lobby** sends everyone back with their decks still chosen. The last winner wears a crown, and everyone's win count shows as a Roman numeral next to their name.

## Files

- `server.js`: game state, shuffling, hidden information, the action log and Scryfall lookups
- `public/app.js`: everything you see and click
- `public/style.css`: the look
