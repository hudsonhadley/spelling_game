## Running
1. From the root, run ```python -m venv .venv``` to create a virtual environment
2. Start the virtual environment using:
  * If linux, ```source .venv/bin/activate``` 
  * If powershell, ```.\.venv\scripts\Activate.ps1```

3. Create ```.appenv``` in the project root and set ```MW_API_KEY=your_dictionary_api_key```.

3. Create the module using ```python -m pip install -e .``` from the root
4. If running for the first time, run ```npm install```
5. Build the typescript with ```npm run build```
6. Run the application using ```python -m flask --app spelling_game.wsgi run``` from the root directory

## Practice sets
Each set contains up to eight words at the chosen difficulty. You can keep guessing after a wrong answer. Missed words and shown answers return at the end of the set, after all fresh words have been practiced. Correcting a missed word on the same turn still leaves its later review scheduled. A missed review goes to the back of the remaining review queue. A set finishes only after every word has been spelled correctly on a turn without mistakes; the results list all words that were missed or revealed.

## Checks
Run `npm test` to build the TypeScript and test the practice queue and game interactions. These tests use Node's built-in test runner without additional packages. Run `python -m unittest discover -s tests -v` for the Flask tests.
