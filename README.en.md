# Mail (邮箱 · io.dbx.mail)

[![Latest release](https://img.shields.io/github/v/release/jinpy666/dbx-plugin-mail?display_name=tag)](https://github.com/jinpy666/dbx-plugin-mail/releases)
[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0--only-blue.svg)](LICENSE)

![Mail overview](docs/media/01-inbox-overview.png)

A local-first, multi-account mail workbench for **DBX**, published as the plugin **邮箱 (io.dbx.mail)**:
IMAP/SMTP, Microsoft 365 (Graph), JMAP, POP3 and local-mail accounts; threaded conversations with a split
inbox (Important/Other), importance badges, bulk select and mark-all-read; snooze, reply reminders and
scheduled send with undo; mail rules and server-side Sieve; sender identities, signatures and OpenPGP
(GnuPG bridge); calendar (CalDAV/Google/Microsoft) with invitations; contacts (CardDAV/Google);
AI summary/translate behind a privacy gate (generation runs through DBX's built-in AI, so the plugin
stores no model endpoint or key); a files view with link services; and 20 MCP tools with a
per-tool permission model for AI automation.

> **License & origin**: this project is released under **AGPL-3.0-only**. The mail engine
> `flectar-mail-core` and `jmap-client` are vendored from [flectar/mail](https://github.com/flectar/mail)
> (AGPL-3.0; jmap-client is dual-licensed Apache-2.0 OR MIT and is used under Apache-2.0), pinned commit
> and patches in [`vendor/flectar/UPSTREAM.md`](vendor/flectar/UPSTREAM.md). This project is not
> affiliated with or endorsed by Flectar. See [NOTICE](NOTICE) and
> [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

Full documentation (features, protocol, privacy, build): see the Chinese
[README.md](README.md).

## Install

Install **邮箱** from the DBX Marketplace, or grab a signed `.dbxp` for your platform from the
[releases page](https://github.com/jinpy666/dbx-plugin-mail/releases) (unsigned candidates are
built by CI; official signing happens on Marketplace sync).

## License

AGPL-3.0-only — © 2026 jinpy.he. Upstream portions © the Flectar Mail contributors.
AGPL-3.0 §13: users interacting with this software over a network are entitled to the complete
corresponding source, which this repository provides.
