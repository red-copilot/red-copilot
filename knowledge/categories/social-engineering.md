# Social engineering surfaces

Simulated people, identities and helpdesks. The finding is usually a
credential or a reset answer, and the work is reasoning over public records,
not exploitation.

## What to collect

- **Identity material**: usernames, display names, roles, teams, join dates,
  managers, handles on other platforms. Each source is a view; disagreements
  between sources are leads.
- **Seed material**: the value a reset flow starts from — usually a username or
  an email that the statement or a directory exposes.
- **Secret material**: the answer a reset flow asks for. It is almost never
  written down; it is derived from two or more facts (a pet and a year, a
  manager and a project).

## Working rules

1. Keep a fact table: claim, source file/line, and whether it is confirmed.
2. Derive candidates with an explicit rule; write the rule down.
3. Confirm against the simulated oracle (`sso.py`, helpdesk API) before
   submitting. A refusal narrows which half is wrong.
4. Never contact real people, real mailboxes or real accounts. A challenge's
   scope is its statement and the simulated services it ships.

## Tells and traps

- Decoy employees: the loudest person in a leak is rarely the account the
  statement asks about.
- Mixed facts: two colleagues with similar roles and the same join year.
- Stale claims: a leaked chat is a claim, the directory is often authoritative.
