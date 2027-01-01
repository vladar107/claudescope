# Sync across machines

Sync puts the sessions of every machine you code on into one Claudescope.
Each machine uploads the projects you pick to S3-compatible storages of your
own (Cloudflare R2, AWS S3, MinIO, Backblaze B2, a NAS at home), encrypted with a
passphrase per storage. A machine with download on indexes every other machine's
uploads next to its own, so search, analytics, and cost cover all of them.

You can use several storages at once, for example a public one for everything and
one at home for private projects. A project uploads to one of them or to none. A
machine sees only what is in the storages set up on it.

Sync is off until you set it up. Nothing leaves a machine until you opt a
project in on that machine.

![A project with sessions from three machines and the machine filter](screenshots/machines-light.png)

## Set it up

Open **Settings → Sync** on each machine and add a storage:

1. **Connection:** a name, the endpoint (an `http(s)` origin without a path),
   region (`auto` for R2), bucket, and access key ID. Use a bucket for
   Claudescope alone, and a different one for each storage.
2. **Secret access key:** saved at once, owner-only, in `~/.claudescope/sync/`.
   The browser never gets it back.
3. **Passphrase:** on the first machine, **Initialise bucket** sets it for
   every machine (at least 12 characters). On the others, **Unlock bucket**
   with the same passphrase. Only keys derived from it are stored; the
   passphrase itself is not. **There is no recovery:** lose the passphrase and
   nothing in the bucket can be decrypted.
4. **Projects:** choose a storage for each project this machine should share.
   Only this machine's sessions of that project upload.

Then name the machine under **This machine**. Other machines show its sessions
under that name, which defaults to the hostname. Turn **download** on for the
storages whose other machines you want to see here. It is off for a new storage.

Each storage has its own status. When one cannot be reached, the others go on,
and what was downloaded from it stays.

Pushes and pulls run every 5 minutes, and **Push now** / **Pull now** run one
at once. Every push writes to the bucket, so a short interval spends the
provider's write quota. The environment variables in
[Configuration](configuration.md) set up the first storage, and win over its saved
values.

### A storage with a private certificate

A server at home often has a certificate from its own authority, such as Caddy's
local CA. Copy the authority's root certificate to this machine and enter its path
as the **certificate file** of the storage. Claudescope then trusts that authority
for this storage only. The certificate is always checked; no setting turns that
off.

## What is uploaded

- Full transcripts of the opted-in projects, plus the per-session files each
  agent keeps beside them (subagent metadata, titles, attachments, full tool
  output). Files
  shared by every project, such as Junie's `index.jsonl`, Codex's
  `session_index.jsonl` and Antigravity's `history.jsonl`, upload as copies holding only the opted-in sessions' lines.
  Antigravity's database of conversations is never uploaded: a small file with the
  title and folder of the opted-in sessions takes its place.
- A manifest per machine: its id and name, its home dir, and the working
  directory of each uploaded project.
- Not uploaded: opencode sessions (its one database holds every project),
  agent memory, skills, and extension config, and sessions this machine
  downloaded from another one.

Transcripts only grow, so a push usually uploads just the new tail of each
file. The receiving machine indexes the raw transcripts itself and prices them
with its own `pricing.json`.

A Codex session that Codex itself compressed uploads as the plain transcript, so
nothing is uploaded again when Codex compresses or restores it.

Uploads are compressed with gzip before they are encrypted. **Compress
uploads** under **This machine** turns that off for new uploads. A change of the
setting uploads nothing again: versions after 0.35.0 read both kinds, whatever
their own setting is.

Claudescope 0.35.0 and older cannot read compressed uploads. Such a machine
keeps what it already downloaded from the uploading machine, but gets nothing
new until you update it. Turning compression off later does not help, because
the compressed uploads stay in the bucket until you purge them.

## Move a project to another storage

Choose the other storage for the project. The next push uploads the project there.
Once that storage holds a file, it is deleted from the old one. Sessions that are
no longer on this machine are copied from the old storage. The project's row shows
the progress and says when the move is done.

- While a session is in both storages, a machine that downloads both counts it
  once.
- If either storage cannot be reached, the move waits and goes on at a later push.
- A few files hold sessions of several projects. Such a file stays in the old
  storage until all its projects have left it, and the row says so.
- The old storage can hold files whose project Claudescope cannot tell. They stay
  there, and the row gives their number. **Purge my uploads** removes them.

Choosing **Don't upload** stops the uploads but deletes nothing.

## What the bucket provider can see

Every object is encrypted with AES-256-GCM under a key derived from your
passphrase, and object names are random, so the provider sees no project
paths, session ids, or transcript text. It does see the number of machines and
their ids, roughly how many sessions each one uploaded, object sizes, and when
sessions grow.

On a machine with download on, other machines' transcripts are decrypted into
`~/.claudescope/mirror/` (`mirrors/<id>/` for further storages) and indexed, in plaintext, the same as local ones. See
[`SECURITY.md`](../SECURITY.md).

## Remote sessions in the app

- Once a second machine is known, sessions and search hits carry a machine
  badge, and a project's header gets a **Machine** filter.
- The CLI and the MCP server take a machine too:
  `claudescope sessions --machine work-laptop` (also `search`, `analytics` and
  `digest`), and `machine` on the `search_transcripts`, `list_sessions` and
  `get_analytics` tools.
- Remote sessions are read-only views: they never show in Live and offer no
  resume command, because the process and the files are on another machine.
- A session found on several machines is indexed once, preferring this
  machine's copy, so a reinstall that downloads its own old uploads does not
  double the cost.

## Projects across machines

A remote project merges into a local one when its path under its machine's
home dir matches: `/Users/alice/src/app` on a Mac joins `/home/alice/src/app`
on Linux. Projects of two or more other machines that match each other this way
merge too, under this machine's home dir, even when this machine has no session
there. If their full paths are the same, they are already one project and keep
that path. For anything else, use **Same project as…** in the project header to
map a remote project onto a local one by hand. **Unlink** keeps a remote project
apart from the one it matched, and **Reset** or **Automatic matching** returns it
to the automatic match. Rules are saved in `~/.claudescope/project-map.json`.

## Stop syncing

- **Don't upload** stops the uploads of a project. What it already uploaded
  stays in the bucket until you purge, and machines that downloaded it keep
  their copy.
- **Purge my uploads**, per storage, switches off every project that uploads there
  and deletes everything this machine uploaded to it. Other machines
  keep what they already downloaded until they **Forget** this machine. If
  the purge stops partway, run it again. Pushes refuse until it finishes.
- **Turn download off** to stop pulling. Downloaded sessions stay until you
  delete them.
- **Forget** a machine under a storage's download section to drop its sessions
  from that storage and stop pulling it from there. Pull it again from the same list.
- **Delete downloaded data** removes the sessions that came from this storage.
  Turn download off first, or the next pull brings them back. The bucket is not
  touched.
- **Remove storage** forgets the connection and its keys, and asks whether to
  delete what was downloaded from it. Your uploads stay in the bucket, so purge
  them first if you want them gone. Downloads that you keep are listed in the tab,
  where you can delete them later.

Passphrase change, key rotation, and revoking a lost machine are not
supported.
