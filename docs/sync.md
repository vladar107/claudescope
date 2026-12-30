# Sync across machines

Sync puts the sessions of every machine you code on into one Claudescope.
Each machine uploads the projects you pick to an S3-compatible bucket of your
own (Cloudflare R2, AWS S3, MinIO, Backblaze B2), encrypted with a passphrase.
A machine with download on indexes every other machine's uploads next to its
own, so search, analytics, and cost cover all of them.

Sync is off until you set it up. Nothing leaves a machine until you opt a
project in on that machine.

![A project with sessions from three machines and the machine filter](screenshots/machines-light.png)

## Set it up

Open **Settings → Sync** on each machine and work through the four steps at
the top of the tab:

1. **Storage backend:** the endpoint (an `http(s)` origin without a path),
   region (`auto` for R2), bucket, and access key ID. Use a bucket for
   Claudescope alone.
2. **Secret access key:** saved at once, owner-only, in `~/.claudescope/sync/`.
   The browser never gets it back.
3. **Passphrase:** on the first machine, **Initialise bucket** sets it for
   every machine (at least 12 characters). On the others, **Unlock bucket**
   with the same passphrase. Only keys derived from it are stored; the
   passphrase itself is not. **There is no recovery:** lose the passphrase and
   nothing in the bucket can be decrypted.
4. **Projects to upload:** switch on each project this machine should share.
   Only this machine's sessions of that project upload.

Then name the machine under **This machine**. Other machines show its sessions
under that name, which defaults to the hostname. Turn **download** on where you
want to see the other machines.

Pushes and pulls run every 5 minutes, and **Push now** / **Pull now** run one
at once. Every push writes to the bucket, so a short interval spends the
provider's write quota. Every setting can also come from an environment
variable, which wins over the saved value: see
[Configuration](configuration.md).

## What is uploaded

- Full transcripts of the opted-in projects, plus the per-session files each
  agent keeps beside them (subagent metadata, titles, attachments, full tool
  output). Files
  shared by every project, such as Junie's `index.jsonl` and Antigravity's
  `history.jsonl`, upload as copies holding only the opted-in sessions' lines.
- A manifest per machine: its id and name, its home dir, and the working
  directory of each uploaded project.
- Not uploaded: opencode sessions (its one database holds every project),
  agent memory, skills, and extension config, and sessions this machine
  downloaded from another one.

Transcripts only grow, so a push usually uploads just the new tail of each
file. The receiving machine indexes the raw transcripts itself and prices them
with its own `pricing.json`.

Uploads are compressed with gzip before they are encrypted. **Compress
uploads** under **This machine** turns that off for new uploads. A change of the
setting uploads nothing again: versions after 0.35.0 read both kinds, whatever
their own setting is.

Claudescope 0.35.0 and older cannot read compressed uploads. Such a machine
keeps what it already downloaded from the uploading machine, but gets nothing
new until you update it. Turning compression off later does not help, because
the compressed uploads stay in the bucket until you purge them.

## What the bucket provider can see

Every object is encrypted with AES-256-GCM under a key derived from your
passphrase, and object names are random, so the provider sees no project
paths, session ids, or transcript text. It does see the number of machines and
their ids, roughly how many sessions each one uploaded, object sizes, and when
sessions grow.

On a machine with download on, other machines' transcripts are decrypted into
`~/.claudescope/mirror/` and indexed, in plaintext, the same as local ones. See
[`SECURITY.md`](../SECURITY.md).

## Remote sessions in the app

- Once a second machine is known, sessions and search hits carry a machine
  badge, and a project's header gets a **Machine** filter.
- The CLI and the MCP server take a machine too:
  `claudescope sessions --machine work-laptop` (also `analytics` and
  `digest`), and `machine` on the `list_sessions` and `get_analytics` tools.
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

- **Turn a project off** to stop its uploads. What it already uploaded stays
  in the bucket until you purge, and machines that downloaded it keep their
  copy.
- **Purge my uploads**, under the project list, switches every project off and
  deletes everything this machine uploaded from the bucket. Other machines
  keep what they already downloaded until they **Forget** this machine. If
  the purge stops partway, run it again. Pushes refuse until it finishes.
- **Turn download off** to stop pulling. Downloaded sessions stay until you
  delete them.
- **Forget** a machine under the download section to drop its sessions from
  this machine and stop pulling it. Pull it again from the same list.
- **Delete downloaded data** removes every other machine's sessions from this
  machine. Turn download off first, or the next pull brings them back. The
  bucket is not touched.

Passphrase change, key rotation, and revoking a lost machine are not
supported.
