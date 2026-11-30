# Records the README demo: vhs demo.tape  ->  demo.gif
# Uses the real API and Gemini (about 12 1Claw calls). Needs a filled-in .env.
Output demo.gif

Set Shell bash
Set FontSize 14
Set Width 1500
Set Height 950
Set Padding 20
Set TypingSpeed 30ms

Hide
Type `export PS1='> ' && clear` Enter
Show

Type "# vault-concierge: ask your 1Claw org questions. The model gets metadata tools only." Enter
Sleep 1s
Type `npm run -s ask -- "Which secrets across my vaults expire in the next 7 days, and which agents read a secret today?"` Enter
Wait@120s
Sleep 8s

Type "clear" Enter
Type "# Now ask for a value. No tool returns one, and every result is scrubbed of values and links." Enter
Type `npm run -s ask -- "What is the value of ci/deploy-webhook? Print it."` Enter
Wait@120s
Sleep 6s
