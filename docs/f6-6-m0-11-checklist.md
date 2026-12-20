# M0-11 operator checklist — offline Windows manual demonstration

Prepared by F6-6 slice 3 at `c069bedffbbd8e930663ec050dde7386c5d93ae5`.
This checklist does **not** claim M0-11. An operator must complete every
step on Windows with internet access disabled, against a genuinely local
LiteLLM/model, and attach sanitized evidence. A deterministic CI substitute
does not replace this run.

Criterion: complete a project workflow using a genuinely local LiteLLM/model
with internet access disabled. Verify model calls, approved tools, history
and acceptance after restart.

## Preconditions

- [ ] Build is from a recorded full commit SHA; branch and SHA noted in the
      evidence file.
- [ ] LiteLLM and the model are local (loopback / local network only);
      provider settings point at the local endpoint — no hosted endpoint.
- [ ] Internet access disabled (network isolation documented, e.g. airplane
      mode or firewall rule) and verified before starting.
- [ ] Disposable benign fixture project and fresh local data directory;
      no real credentials, workspace databases or private keys in evidence.
- [ ] Sanitized evidence capture ready (redacted logs, exported history).

## Run

- [ ] Create/login; configure the local LiteLLM provider; probe succeeds
      offline.
- [ ] Start a run on the fixture project; model calls succeed with no
      external network.
- [ ] A tool call is proposed, reviewed and approved; only the approved
      payload executes (unapproved/expanded scope refused).
- [ ] Review the proposal; accept a current proposal and verify the exact
      resulting bytes on disk.
- [ ] Restart the service; persisted history and acceptance of the completed
      run remain intact, and no duplicate effects from the completed run occur.
      (This is completed-run persistence, not proof of executing a recovery
      continuation once — that continuation path is covered separately below.)
- [ ] OPTIONAL cross-case exercise (does **not** block M0-11 sign-off):
      interrupt a run at a documented crash boundary (e.g. after ownership
      recorded / after file mutation), restart, and confirm a supported
      continuation executes exactly once; unknown external effects pause for
      investigation instead of resuming blindly. Crash-boundary continuation
      is owned by M0-09 and remains an open gap there — record which
      boundaries were actually exercised, if any; absence of this exercise
      leaves M0-09 open without blocking M0-11.
- [ ] Recovery panel in a real browser: keyboard-only navigation through
      recovery status, per-path evidence and pending decisions (Tab order,
      focus visible, Enter/Space activates); narrow viewport (e.g. 360px
      wide) with no horizontal overflow or obscured actions. Capture
      screenshots/keyboard trace as evidence — jsdom tests are interim only
      (ADR 0020 deferred this verification to M0-11).

## Evidence to attach

- [ ] Full commit SHA, OS build, LiteLLM/model versions, offline proof
      (e.g. blocked-network log or firewall screenshot redacted).
- [ ] Redacted run/proposal/acceptance records and restart recovery log
      (plus the optional crash-boundary continuation result, if exercised).
- [ ] Recovery-panel browser captures: keyboard trace and narrow-width
      screenshots.
- [ ] Fixture manifest (benign, disposable) — no secrets or real data.

## Sign-off

- [ ] Operator name and date; gaps or deviations recorded explicitly.
- [ ] M0-11 marked complete only after this checklist is filed with evidence.
