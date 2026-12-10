# Raspberry Pi deployment

The production worker runs on `pi` as `maddyvoice.service`, independently of
the Mac. It starts at boot and restarts after failure. No inbound port is needed.

Deployment is manual over SSH. Pushing to `origin/main` does not update the Pi:
[GitHub Actions](../.github/workflows/check.yml) runs checks, tests, media
verification, analysis and a build, without a deployment step. There is no
deployment script or automatic pull on the Pi.

[maddyvoice.service](maddyvoice.service) runs the application as `maddyvoice`: it
polls Telegram, merges voices into episodes, transcribes and titles them through
the OpenAI audio API and the local CLIProxyAPI, renders videos with FFmpeg and
publishes them to YouTube.

[maddyvoice-topics.service](maddyvoice-topics.service), the [topic service](#topic-service)
that titled single voices from YouTube captions and Telegram comments, is
switched off since 2026-11-14 and disabled at boot. Its unit and state stay on
the Pi for retitling the single videos published before episodes.

The worker runs TypeScript source directly with the pinned Bun in
`/opt/maddyvoice/bin/bun`; the `dist` build is not used by the services.

| Location                                  | Purpose                                                              |
| ----------------------------------------- | -------------------------------------------------------------------- |
| `/opt/maddyvoice`                         | Application source, dependencies and pinned ARM64 Bun                |
| `/etc/maddyvoice.env`                     | Runtime settings, mode `0640`, owner `root:maddyvoice`               |
| `/etc/maddyvoice-topics.env`              | Topic service's proxy key and Telegram profile                       |
| `/var/lib/maddyvoice`                     | Private BoxDB state, authorization, source audio and rendered videos |
| `/var/lib/maddyvoice-topics`              | Private topic service state                                          |
| `/etc/systemd/system/maddyvoice*.service` | Installed copies of both service units                               |
| `/opt/ffmpeg`                             | Static ARM64 FFmpeg 9.0 build used by the publisher                  |
| `/usr/bin/chromium`                       | Debian Chromium that renders the video's post card                   |

Data stays on the system disk's ext4 filesystem. The external exFAT media disk
is not used for database files or credentials. The service runs under its own
unprivileged account; its data directory is mode `0700` and authorization files
are mode `0600`.

## Deploy an update

This procedure assumes the Pi is already provisioned with the SSH alias
`pi`, sudo access, FFmpeg in `/opt/ffmpeg`, Chromium, pinned Bun and `tg`, working YouTube and Telegram
authorization, a running CLIProxyAPI with a Codex login, and its client key in
`/etc/maddyvoice-topics.env`. It
updates application code without replacing runtime data.

A deployment preserves existing videos. To fill historical gaps across the
current publication boundary, use the explicitly authorized catch-up command
below. Existing YouTube publication dates cannot be reordered by a code update.

1. Select a reviewed commit and run the checks from that revision on the Mac:

   ```sh
   just check
   just test
   just analyze
   just build
   ```

2. Package and transfer only the runtime files. Replace the revision placeholder
   with the full commit SHA. `git archive` excludes uncommitted changes; commit
   the intended release before creating its archive.

   ```sh
   maddyvoice_revision=FULL_REVIEWED_COMMIT_SHA
   maddyvoice_bundle="$(mktemp -t maddyvoice-release)"
   git archive --format=tar.gz --output="$maddyvoice_bundle" "$maddyvoice_revision" src assets db deploy scripts package.json bun.lock
   scp "$maddyvoice_bundle" pi:/tmp/maddyvoice-release.tar.gz
   ```

   This excludes local `data`, `.env`, `node_modules` and credentials. Keep the
   existing `/opt/maddyvoice/bin` binaries when replacing source files.

3. Connect with `ssh pi`. Run the remaining commands on the Pi. Stop both
   services and verify they have exited; do not run manual jobs during rollout:

   ```sh
   sudo systemctl stop maddyvoice
   ```

   Before applying schema changes, take a verified cold backup as described in
   [Recovery](#recovery). Review the release's migrations before opening its CLI.

4. Extract the release and install Linux ARM64 dependencies on the Pi:

   ```sh
   sudo tar --extract --gzip --file=/tmp/maddyvoice-release.tar.gz --directory=/opt/maddyvoice --no-same-owner
   cd /opt/maddyvoice
   sudo /opt/maddyvoice/bin/bun install --production --frozen-lockfile
   ```

   Keep application source and dependencies root-owned and readable by both
   service accounts. Do not copy macOS `node_modules` or overwrite
   `/var/lib/maddyvoice`, `/var/lib/maddyvoice-topics`, `/etc/maddyvoice.env`,
   or `/etc/maddyvoice-topics.env` with local copies.

5. Validate and install both service units, then reload systemd:

   ```sh
   sudo systemd-analyze verify deploy/maddyvoice.service deploy/maddyvoice-topics.service
   sudo install -m 0755 deploy/tg /opt/maddyvoice/bin/tg
   sudo install -m 0644 deploy/maddyvoice.service deploy/maddyvoice-topics.service /etc/systemd/system/
   sudo install -D -m 0644 deploy/notify-failure.conf /etc/systemd/system/maddyvoice.service.d/notify-failure.conf
   sudo install -D -m 0644 deploy/notify-failure.conf /etc/systemd/system/maddyvoice-thumbnails@.service.d/notify-failure.conf
   sudo systemctl daemon-reload
   ```

6. Open the publisher's database with its actual account and environment, then
   start the services:

   ```sh
   sudo -u maddyvoice /opt/maddyvoice/deploy/maddyvoice status
   sudo systemctl start maddyvoice
   ```

   Leave `maddyvoice-topics` stopped and disabled; installing its unit does not
   start it.

   Opening BoxDB applies pending migrations automatically, including when using
   `status`. The wrapper loads `/etc/maddyvoice.env`; running `bun` directly from
   an arbitrary directory can use different settings and a different database.
   If a migration or readiness check fails, leave the publisher stopped and
   inspect the error before continuing. Verify both services and recent logs
   with the commands below. Check publication and title errors in CLI `status`.

## Install FFmpeg

The publisher uses FFmpeg 6.1+, and Debian bookworm ships 5.1. The publisher uses
a checksum-verified [BtbN](https://github.com/BtbN/FFmpeg-Builds) ARM64 GPL build
instead; the system package stays installed for other software. On the Pi:

```sh
cd "$(mktemp -d)"
ffmpeg_url=https://github.com/BtbN/FFmpeg-Builds/releases/download/latest
curl -fsSLO "$ffmpeg_url/ffmpeg-n9.0-latest-linuxarm64-gpl-9.0.tar.xz"
curl -fsSLO "$ffmpeg_url/checksums.sha256"
grep ' ffmpeg-n9.0-latest-linuxarm64-gpl-9.0.tar.xz$' checksums.sha256 | sha256sum -c -
tar -xf ffmpeg-n9.0-latest-linuxarm64-gpl-9.0.tar.xz
ffmpeg_build="$(basename ffmpeg-n9.0-*/)"
sudo mv "$ffmpeg_build" "/opt/$ffmpeg_build-$(date +%Y%m%d)"
sudo ln -sfn "/opt/$ffmpeg_build-$(date +%Y%m%d)" /opt/ffmpeg
```

`/etc/maddyvoice.env` selects it:

```dotenv
FFMPEG_PATH=/opt/ffmpeg/bin/ffmpeg
FFPROBE_PATH=/opt/ffmpeg/bin/ffprobe
```

Restart the publisher after changing the build. To roll back, point the
`/opt/ffmpeg` link at the previous build.

BtbN no longer publishes 9.0, and its 9.1 build stalls on posts with several
photos: the encode stops after a few frames and ignores `SIGTERM`. Keep the
installed 9.0 build until a newer one passes `just test`.

## Install Chromium

The publisher renders each video's Telegram-style post card once with headless
Chromium, then animates it with FFmpeg. Thumbnails are rendered with Chromium too. Install Debian's package on the Pi:

```sh
sudo apt-get install -y chromium
```

It is found on `PATH`; set `CHROMIUM_PATH` in `/etc/maddyvoice.env` to use a
different binary. Chromium runs inside the service's sandbox with a temporary
profile in the render workspace and needs no display. The card downloads the
channel avatar from Telegram and reaction emoji from `cdn.jsdelivr.net`, falling
back to Telegram's smaller emoji images.

## Thermal guard

The Pi has no cooler. While FFmpeg runs, the worker reads the CPU temperature every
second, stops FFmpeg with `SIGSTOP` at 70 °C and continues it with `SIGCONT` once
the CPU cools to 65 °C. The video is unchanged; rendering only takes longer. Pauses
and resumes appear in the journal. Set `RENDER_PAUSE_CELSIUS` and
`RENDER_RESUME_CELSIUS` in `/etc/maddyvoice.env` to change the thresholds; the
firmware itself throttles at 80 °C.

The guard covers only renders on the Pi; with [Boat rendering](#render-on-boat)
it runs only while Boat is unavailable.

## Render on Boat

With `RENDERER=boat` the worker encodes videos on a [Boat](https://boat.dev)
sandbox. The Pi keeps everything else: the database, the queue, the Telegram
downloads, the post card and the still frames, the YouTube upload. For each video
it packs the encoder's inputs into one archive, starts a `default` sandbox (4
vCPU) from the saved snapshot `maddyvoice-ffmpeg` without the account's secrets,
uploads the archive, runs FFmpeg there, downloads the MP4 and deletes the
sandbox. A 17-minute episode takes about three minutes and costs a fraction of a
cent of the plan's included time.

When Boat fails, the worker tries again after one minute and after two more,
each time on a new sandbox, then renders on the Pi. A failed or interrupted job
deletes its sandbox; if the deletion fails too, the sandbox stops on its own
after two hours.

`/etc/maddyvoice.env`:

```dotenv
RENDERER=boat
BOAT_API_KEY=boat_...
# BOAT_SNAPSHOT=maddyvoice-ffmpeg
```

Create the key from a Mac signed in to the paid account and write it straight to
the Pi, so that it appears in no terminal or log. The `ci` preset lets the key
create sandboxes and delete only those it created. It expires after a year;
after that every render fails over to the Pi with warnings in the journal, until
a new key replaces it.

```sh
boat api-key create maddyvoice-render --preset ci --ttl 365d --json | jq -r .secret |
  ssh pi 'key=$(cat); printf "BOAT_API_KEY=%s\n" "$key" | sudo tee -a /etc/maddyvoice.env >/dev/null'
```

Restart the worker; the journal shows `Rendering on Boat sandbox bx_…` for each
video. Set `RENDERER=local` or remove it to render on the Pi again.

The snapshot holds Ubuntu 24.04's FFmpeg 6.1, the version of the CI checks, and
keeps it when Boat updates its image. To rebuild it:

```sh
id=$(boat new --no-env --name maddyvoice-ffmpeg-build --json | jq -r 'select(.event=="ready") | .id')
boat scp deploy/boat-ffmpeg.sh "$id:boat-ffmpeg.sh"
boat exec "$id" -- bash boat-ffmpeg.sh
boat snapshot "$id" maddyvoice-ffmpeg
boat delete "$id" --yes
```

## Operate

From the Mac:

```sh
ssh pi 'sudo systemctl status maddyvoice --no-pager'
ssh pi 'sudo journalctl -u maddyvoice -n 50 --no-pager'
ssh pi 'sudo systemctl restart maddyvoice'
```

On the Pi, use the same environment and account for CLI operations:

```sh
sudo -u maddyvoice /opt/maddyvoice/deploy/maddyvoice status
sudo systemctl stop maddyvoice
sudo -u maddyvoice /opt/maddyvoice/deploy/maddyvoice history --since 2026-10-13 --until 2026-10-27
sudo systemctl start maddyvoice
```

Stop the service before manual `scan`, `history`, `upload`, `run`, `titles`,
`resolve` or `retry` commands. The worker lock prevents two processes from
publishing through the same database.

The Mac's LaunchAgent is uninstalled after cutover. Its retained local database
is an old copy: do not start a second production worker or copy that database
back over the Pi's current state.

## Error notifications

Failures a person should act on reach the owner's Telegram through the personal
notifications Worker, under the service name `maddyvoice`. The worker reports:

- a publication that fails three attempts in a row (the queue behind it waits);
- a recording that enters `review` (repeated once a day while it stays there);
- a title that fails three attempts in a row, or whose video ID changed;
- a polling or title cycle that fails three times in a row, such as Telegram or
  YouTube being unreachable for 15 minutes;
- an exit with an error before systemd restarts it.

Each problem is reported again no sooner than six hours later, across restarts;
`/var/lib/maddyvoice/notifications.json` keeps when each was last sent. Once a
reported problem clears, an `info` message says so. Single timeouts that the next
cycle recovers from are not reported. Notifications go out only from `run`
without `--once`; other CLI commands print their errors instead.

`/etc/maddyvoice.env` holds the address and the service's key:

```dotenv
NOTIFY_URL=https://notifications.y87cgp.workers.dev
NOTIFY_KEY=maddyvoice.<key>
```

Issue the key on the Mac with the personal-notifications skill and pipe it to the
Pi, so that it appears in no terminal or log:

```sh
bun ~/.claude/skills/personal-notifications/scripts/service-key.ts maddyvoice |
  ssh pi 'key=$(cat); printf "NOTIFY_URL=https://notifications.y87cgp.workers.dev\nNOTIFY_KEY=%s\n" "$key" | sudo tee -a /etc/maddyvoice.env >/dev/null'
```

Without these settings the worker runs silently. The drop-in
[notify-failure.conf](notify-failure.conf) also connects `maddyvoice.service` and
the thumbnail batches to the host's `notify-failure@` template, which reports a
unit with its journal tail once systemd gives up on it: after ten failed starts
in five minutes, or a batch stopped with exit 78.

## Recovery

For a cold backup or host migration, stop both services, verify they have exited,
and copy both private state directories and `/etc/maddyvoice.env`, including any
BoxDB WAL file. Copy `/etc/maddyvoice-topics.env` when migrating hosts.
Use BoxDB's conversion or backup facilities for a live snapshot. Protect backups
as credentials, and run BoxDB's full file check after restoration. Any queued
video paths must refer to the restored files; preserve upload session URLs.

For a code rollback, transfer the previous compatible Git revision using the
same deployment procedure. A code rollback does not undo database migrations
or YouTube actions. Do not restore an old database over newer upload sessions
or video IDs; reconcile external outcomes before restoring state.

If Google authorization is revoked, authorize the same channel from the Mac,
transfer only the new `youtube-auth.json` securely to the Pi, restore its owner
and mode `0600`, and restart the service. Do not expose its contents in logs.

Source audio remains in `/var/lib/maddyvoice/voices` and rendered videos in
`/var/lib/maddyvoice/videos`. Check free space periodically.
Resource settings are declared in the service units. Memory limits require
kernel cgroup support; do not treat the declared values as a verified hard cap
on this Pi.

## Episodes

The publisher merges voices into [episodes](../README.md#episodes) and
transcribes, titles and describes them itself. Before starting a release with
episodes, add to `/etc/maddyvoice.env` the proxy address and client key (the same
key as in `/etc/maddyvoice-topics.env`) and the OpenAI key restricted to
`/v1/audio`:

```dotenv
OPENAI_BASE_URL=http://127.0.0.1:8317/v1
OPENAI_API_KEY=<proxy client key>
OPENAI_TRANSCRIPTION_API_KEY=<OpenAI key restricted to /v1/audio>
```

The migration that introduces episodes takes the live cursor as the switch:
recordings already queued publish one by one, newer ones as episodes; the topic
service was needed until no single recording waited for its title. Transcripts
are kept in the publisher's BoxDB and backed up with it.

Names that the publisher finds in Maddyson's posts are kept in its BoxDB as
[additions to the dictionary](../README.md#names-from-posts). To move them into
`assets/names.json`, export them on the Mac in a checkout of `main` and merge them:

```sh
ssh pi sudo -u maddyvoice /opt/maddyvoice/deploy/maddyvoice names export > data/name-additions.json
bun run cli names merge data/name-additions.json
```

The export can run while the publisher works. After the reviewed file is
deployed, the publisher marks the moved names and rejects the names removed from
the file. Reject an addition that should not reach the file on the Pi:

```sh
sudo -u maddyvoice /opt/maddyvoice/deploy/maddyvoice names reject 'Name'
```

## Topic service

The topic service is switched off: episodes are titled by the publisher itself.
It is only needed again to retitle single videos published before episodes
(`titles --regenerate`) or to publish a single voice imported from history below
the switch point. Turn it on for that and off again afterwards:

```sh
sudo systemctl enable --now maddyvoice-topics
curl --fail --retry 10 --retry-delay 1 --retry-connrefused http://127.0.0.1:11435/health
# Uncomment TOPICS_URL in /etc/maddyvoice.env, then restart the publisher.
sudo systemctl restart maddyvoice
```

The rest of this section describes the service when it runs.

`maddyvoice-topics.service` runs the loopback topic endpoint on port `11435` as
`pi`. The publisher keeps its separate `maddyvoice` account and private YouTube
authorization. The topic service calls the Pi's `cliproxyapi.service` at
`http://127.0.0.1:8317/v1` with the Responses API. The proxy owns the Codex
login; the topic service holds only the proxy client key in
`/etc/maddyvoice-topics.env`, never in the application repository or publisher data.

Models and the proxy URL are configured in the service unit;
[the model adapter](../src/model.ts) defines output schemas and web search.
Caption text and selected comment bodies are sent to OpenAI through the proxy,
using the Codex account's usage limits. It does not need Ollama, local model
weights or a paid transcription key.

While the service runs, the publisher environment contains:

```dotenv
TOPICS_URL=http://127.0.0.1:11435
```

The topic service loads `/etc/maddyvoice-topics.env`. Create it with mode `0640`
and owner `root:maddyvoice`, with the proxy client key and a Telegram profile already authorized for the
service's account and environment:

```dotenv
OPENAI_API_KEY=<proxy client key>
TG_PROFILE=personal
TG_PATH=/opt/maddyvoice/bin/tg
# TELEGRAM_CHANNEL=maddysontg
```

Install `tg` and its runtime dependencies on the Pi before starting this version.
The supplied wrapper uses Node at `/usr/local/bin/node` and the existing global
package under `/home/pi/.bun/install/global/node_modules`. The service binds that
package read-only and shares `pi`'s existing Telegram configuration, session,
WireCat database and cache through its private home mount. XDG paths select those
original directories; the user D-Bus address preserves keyring access. Do not set
`TG_CONFIG_DIR`, `TG_STATE_DIR` or `TG_CACHE_DIR` for this login: they change the
keyring namespace. Do not copy or recreate credentials during deployment.
`TG_PROFILE` is required; `TG_PATH` defaults to `tg` outside the example above.
If `TELEGRAM_CHANNEL` is customized, set it identically in both services.

Topics wait until the source Telegram post is at least one hour old, including
manual `titles --now` batches. The reader selects the earliest 500 comments and
passes only text bodies to nickname extraction. It verifies the original post
timestamp before reading the thread. Telegram read failures and incomplete scans
use the existing title retry queue; closed or empty threads use the registry
generator. New videos remain private until their title and thumbnail are confirmed;
metadata waits block later recordings. Updates to already published videos continue
in the separate metadata worker.

The health route checks service readiness; generating a real title also verifies
Telegram access, the proxy key and model access. If the proxy's Codex login expires,
reauthorize it as described in the CLIProxyAPI setup; if the client key rotates, replace it
in `/etc/maddyvoice-topics.env` and restart the topic service. Model failures retain metadata for retry and
keep staged videos private. The transcript cache is removed after a
topic is saved; generated topics and application publication state stay in BoxDB.

Stop the publisher before a manual title batch:

```sh
sudo systemctl stop maddyvoice
sudo -u maddyvoice /opt/maddyvoice/deploy/maddyvoice titles --limit 10 --now
sudo systemctl start maddyvoice
```

To regenerate all automatically managed titles with the current model and
editorial policy, add `--regenerate --limit 100 --now` to `titles`. This preserves
the previous remote title for reconciliation and skips manually edited titles.

For an authorized two-week catch-up, keep the publisher stopped and run:

```sh
sudo -u maddyvoice /opt/maddyvoice/deploy/maddyvoice catch-up --days 14 --allow-out-of-order --limit 100
sudo -u maddyvoice /opt/maddyvoice/deploy/maddyvoice status
sudo systemctl start maddyvoice
```

The exception is persisted only on unfinished recordings found in that complete
scan. Processing, backoff and review still block later recordings. If interrupted,
resume the same queue with `upload` or the service; do not clear upload sessions.
Normal history imports and new recordings retain the publication boundary.

## Resume a thumbnail update batch

An approved immutable batch lives under `/var/lib/maddyvoice/thumbnail-<name>/`
with `manifest.json` and its `images/` directory, owned by `maddyvoice` and private
to that account. See the thumbnail commands in the root README for its format.
Install the batch service and enable that specific instance:

```sh
sudo install -m 0644 deploy/maddyvoice-thumbnails@.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now maddyvoice-thumbnails@<name>.service
```

It retries transient failures every 30 minutes, preserves confirmed updates in
`progress.json` and stops after all images are applied. Exit 78 stops automatic
retries for a batch requiring review. This service has a separate batch lock and
can run alongside the publisher: it changes only thumbnails of the exact video
IDs in the manifest, after verifying channel ownership and recording markers.
After correcting a failure that stopped retries, resume the same instance with
`sudo systemctl restart maddyvoice-thumbnails@<name>.service`; keep its manifest,
images and progress file unchanged. Temporary DNS and connection failures retry
automatically with exit status 75.
