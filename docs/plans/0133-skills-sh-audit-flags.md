# 0133 — skills.sh audit flags for skills

- **Status:** done
- **Date:** 2026-12-22
- **PR:** [#190](https://github.com/vladar107/claudescope/pull/190)

## Context

[0132](./0132-osv-malware-badge.md) put an OSV verdict on MCP server rows.
Skills have no package registry, but the ones installed with the `skills` CLI
come from a repository that skills.sh has audited with outside providers (Gen
Agent Trust Hub, Socket, Snyk). The December 2026 skills.sh malware campaign
spread through exactly that install path.

## Goal

A skill installed with the `skills` CLI shows what the skills.sh providers
said about it, and every other skill says plainly that nothing outside can
vouch for it.

## Decisions

- **Same opt-in setting** — `securityChecks` covers both sources. Rejected: a
  second switch for one more lookup of the same kind.
- **Identity from a recorded source only** — `~/.agents/.skill-lock.json` and
  `<project>/skills-lock.json` name the source repository of a skill, matched
  to a listed skill by the real path of its directory. A plugin skill takes the
  GitHub repository of the marketplace its plugin came from, since a setup
  built on plugins has no lock file at all. A skill with neither is "not
  checkable": guessing a source from a name would attach someone else's
  audit.
- **Public GitHub sources only** — the repository is first asked for on
  GitHub's API, as the CLI does, and a private one is never sent to skills.sh.
  Other source types are left out.
- **The documented endpoint** — `GET /api/v1/skills/audit/{source}/{skill}`.
  It lists more providers than the CLI's own batch call, and it answers 404
  for a delisted skill where the batch call served a stale pass. Its docs say
  a token is required, though it answers without one, so access may close: any
  status other than 200 or 404 is an incomplete answer.
- **A pass is not "safe"** — an audit carries no content hash, and the
  providers missed most of the December campaign. A pass reads "no provider
  flagged it" with the audit date; a warn or fail names the providers.
- **One provider is amber, two are red** — a single provider fails widely
  used skills (Snyk fails Anthropic's own `skill-creator`), so one flag is a
  prompt to look and agreement between providers is the alarm.
- **A repository's lock file is untrusted** — it applies only to skill
  directories inside that project, and the global lock wins for a shared
  directory, so a repository cannot attach a clean source to a home skill.
  Names over 255 characters and entries past the first 2,000 are ignored, and
  only a skill some agent lists is looked up, so a lock file cannot stall the
  server or spend GitHub's anonymous quota.
- **Cached like OSV** — answers live a day in
  `~/.claudescope/skill-audits.json`, and the two sources refresh
  independently, so one being down does not hold back the other. Each answer
  is saved as it arrives, and a host that rate-limits or cannot be reached is
  not asked again in that pass.

## Approach

1. Shared types: `InstalledSkill.check`, `SkillsResponse.securityChecks`,
   `SkillAudit`.
2. `data/security/skills-lock.ts`: the two lock files.
3. `data/security/skills-sh.ts`: the GitHub visibility check and the audit
   call.
4. `data/security/skill-audits.ts`: the cache, the refresh, the verdict.
5. Web: a Check column on the skills tables.

## Files affected

- `packages/shared/src/api.ts`
- `packages/server/src/data/security/*`, `data/skills.ts`, `config.ts`,
  `settings.ts`, `routes/skills.ts`
- `packages/web/src/pages/extensions/*`, `pages/settings/SettingsPage.tsx`
- `docs/configuration.md`, `CLAUDE.md`

## Testing

`npm test` and `npm run typecheck`. Cases against local fake GitHub and
skills.sh servers: nothing sent while off, exact request URLs with secrets
planted in the lock entry, a private repository never reaching skills.sh,
malformed answers, a corrupt cache, one source down. `verify` against
sandboxed fixtures for every state of the column.

## Risks / open questions

- skills.sh may start to enforce the token its docs describe; every row then
  stays "not checked yet".
- A verdict is for the skill's name in its repository, not for the files on
  this disk.
- A hand-written skill, or one copied in without the CLI, has no source and
  is never checked.
- A marketplace can list a plugin that lives in another repository; its
  skills are asked about under the marketplace's repository and may read "no
  audit". Only Claude Code records a marketplace's repository.
