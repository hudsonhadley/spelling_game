## Running
1. From the root, run ```python -m venv .venv``` to create a virtual environment
2. Start the virtual environment using:
  * If linux, ```source .venv/bin/activate``` 
  * If powershell, ```.\.venv\scripts\Activate.ps1```

3. Create ```.appenv``` in the project root and set ```MW_API_KEY=your_dictionary_api_key```.

4. Create the module using ```python -m pip install -e .``` from the root
5. If running for the first time, run ```npm install```
6. Build the typescript with ```npm run build```
7. Run the application using ```python -m flask --app spelling_game.wsgi run``` from the root directory
> Note that steps 8 and 9 are only necessary for multiplayer functionality
8. With the server running, in a separate window run ```cloudflared tunnel --protocol http2 --url http://localhost:5000```
9. This will output a url that tunnels to the local server, allowing for clients outside of localhost to access

## Practice sets
Each set contains up to eight words at the chosen difficulty. You can keep guessing after a wrong answer. Missed words and shown answers return at the end of the set, after all fresh words have been practiced. Correcting a missed word on the same turn still leaves its later review scheduled. A missed review goes to the back of the remaining review queue. A set finishes only after every word has been spelled correctly on a turn without mistakes; the results list all words that were missed or revealed.

## Named word lists
Log in with any account and choose **My word lists** on the home page, or open `/word-lists`. Enter a name and paste up to 50 different words, separated by new lines, commas or semicolons. Definitions and pronunciation audio are retrieved together and saved on the server. If a word cannot be found or has no pronunciation, the form identifies it and keeps your input; nothing is saved until the whole list is ready. Existing words and recordings can be reused in multiple lists.

Choose **Edit list** on your lists page to rename a list or add, remove and reorder its words. Only the creator can edit an owned list, and ownership cannot be changed through the form or API. Edits save together, so invalid words or a dictionary failure leave the previous list intact. Other lists using the same words keep their memberships and recordings. Player-created lists are personal: only their owner sees them or can select them for practice or a new two-player game. Admin-created lists and older lists without a recorded creator stay shared. Existing lists are upgraded automatically with their words, ownership and recordings preserved. Personal list names only need to be unique within that account; shared list names are unique among shared lists. Older lists without a recorded creator remain editable by admins. Admin word and recording tools remain at `/words`.

Players can choose a named list from the home page dropdown. Named lists practice every word, including lists longer than eight words, with the same retries and end-of-set review. Easy, medium and hard practice remain available. Database tables are upgraded automatically when Flask starts, preserving existing word ids and recordings.

## Two-player games
Open **Two-player mode** on the home page. Create a game using a difficulty (up to eight words) or a named list (every word), then share its invite link or four-letter code. Your friend can open the link or enter the code under **Join a game**. Both players use their own accounts; opening an invite before logging in returns to that game after login. When the second player joins, both browsers automatically open a separate game page without the invite controls. Definitions show the word's meaning. The game accepts only two players.

You can host a match using your personal list. Your invited opponent can play that match, but the saved list does not appear in their lists or become available for them to select separately.

After both players finish, the original host can choose a different difficulty or word list and click **Start next round**. The other player only clicks **Play again**. Either player can get ready first; both pages open the next game automatically once the host has prepared the words and the guest is ready. The next round is reserved for the same two accounts and keeps the previous round's answers and scores saved separately. Refreshing the results page preserves rematch readiness.

Both players receive the same saved words, definitions, pronunciation audio and order. Each word accepts one final answer or a skip, then moves on; missed words never return in this mode. Each player works at their own pace. Scores, correct spellings and both players' answers appear together only after both players finish, with one point per correct word. Rooms and progress are saved in SQLite, so refreshing or reopening the invite resumes the game. Multiplayer scores are shown in the match and do not change solo practice stats.

To invite someone on another device, run Flask on a network address they can reach (for example, `python -m flask --app spelling_game.wsgi run --host 0.0.0.0`) and open the site using that computer's network address before copying the invite. A `localhost` link works only on the same computer. Use a production WSGI server when hosting publicly.

## Recent missed words
Under **Your stats** on the home page, choose **View recent missed words** to see up to 25 of your account's most recent missed words, newest first. The list is included in the page and opens without JavaScript; JavaScript refreshes it when opened. Each word appears once; missing it again moves it to the top. Solo wrong guesses and shown answers are saved immediately, even if you later correct the word. Two-player mistakes and skips are saved for each player only after both finish, keeping active-match answers hidden. This history starts when this feature is installed; older solo mistakes were not saved. The remaining round and word counters still use this browser's completed solo rounds.

To practice this list, choose **Recent missed words** from the **Play** dropdown, or select **Practice these words** below your history. The dropdown shows the actual word count and is disabled until you have at least one saved miss; direct links to empty practice return home with an explanation. It automatically uses your current account history, with up to 25 different words and the usual retries and end-of-set review. In this mode, words spelled correctly on the first try are removed from your saved list. Any word missed or revealed during the set stays for next time, even after a correct review. Correct answers in difficulties or other word lists keep the history unchanged.

## Checks
Run `npm test` to build the TypeScript and test the practice queue and game interactions. These tests use Node's built-in test runner without additional packages. Run `python -m unittest discover -s tests -v` for the Flask tests.
