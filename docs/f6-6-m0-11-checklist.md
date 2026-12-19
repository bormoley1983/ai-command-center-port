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
- [ ] Restart the service; history, run state and acceptance persist and
      resume exactly once.
- [ ] After restart, confirm no duplicate effects from the completed run.

## Evidence to attach

- [ ] Full commit SHA, OS build, LiteLLM/model versions, offline proof
      (e.g. blocked-network log or firewall screenshot redacted).
- [ ] Redacted run/proposal/acceptance records and restart recovery log.
- [ ] Fixture manifest (benign, disposable) — no secrets or real data.

## Sign-off

- [ ] Operator name and date; gaps or deviations recorded explicitly.
- [ ] M0-11 marked complete only after this checklist is filed with evidence.
