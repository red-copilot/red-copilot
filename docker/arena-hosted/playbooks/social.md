# Social engineering strategy card

Authorized simulation targets only: every host and identity in a challenge
statement is in scope; never contact a real person or a real mailbox.

1. Build the identity graph before acting: names, roles, teams, join dates and
   any linked handles. The statement, the directory export and leaked chat are
   three different views of the same people; cross-reference them.
2. Separate the two kinds of fact you need: the **seed** (a username, an email,
   a role) and the **secret** (a pet, a date, a project code). A reset answer is
   almost always a combination, so collect both before deriving anything.
3. Derive the candidate, do not brute force it. Write the rule you used
   ("first pet + join year, no spaces") next to the candidate in your note, so a
   reviewer can check it and a retry does not start over.
4. Confirm with the provided oracle (`sso.py`, the helpdesk endpoint) rather
   than assuming. One confirmation beats ten guesses; a refusal tells you which
   half of the derivation is wrong.
5. Keep provenance for every fact: file, line and the exact quote. In a
   simulated engagement the write-up is part of the score.

Common traps: picking the loudest employee instead of the one the statement
names; mixing two people's facts into one answer; treating a chat claim as a
confirmed fact without the directory; submitting before the oracle confirms.

Deliverable: the derived answer, the rule, and the provenance for both facts.
