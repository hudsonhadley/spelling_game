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

## Checks
Run `npm test` to build the TypeScript and test the practice queue and game interactions. These tests use Node's built-in test runner without additional packages. Run `python -m unittest discover -s tests -v` for the Flask tests.
