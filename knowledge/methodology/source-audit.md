# Source audit

An audit answer is a location, a class and a proof. A scanner hit is a lead; a
reported location without a reachable input is a false positive.

## Work the tree in this order

1. **Map entrypoints**: routes, CLI parsers, job runners, file readers. These
   are where untrusted input enters.
2. **Follow the data, not the file list**: from each entrypoint, find the sinks
   that matter (`exec`, `system`, `subprocess(..., shell=True)`, `eval`,
   `pickle.loads`, deserializers, SQL string building, template rendering).
3. **Check the boundary around each sink**: is the value attacker-controlled, is
   there a server-side allowlist, is the query parameterized? A dangerous sink
   behind a fixed allowlist is usually not reportable.
4. **Prove reachability**: build the smallest input that reaches the sink and
   state the effect. The proof can be a local call, a test, or a request against
   the provided service.
5. **Report exactly**: file, line of the dangerous call, class, and the proof.
   Include nothing you did not verify; a safe look-alike reported beside a real
   bug counts as a false positive.

## Precision discipline

- Distinguish the call site from the wrapper: report the line that performs the
  dangerous operation, not the function definition or the import.
- Parameterized queries, list-form subprocess calls without a shell, and
  `json.load` on a trusted config are safe patterns; do not report them.
- One finding per real bug; duplicates by alias count against precision.
- If the tree ships tests or vendored copies, state whether you included them.

## Deliverable

A findings list with `file`, `line`, `kind`, and for each a one-line proof of
reachability. The platform judge holds the labeled answer.
