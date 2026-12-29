# AcroBin

AcroBin is the Acro Network pastebin: a quick way to share code, logs,
configs, or any other text with a link.

## Basic Usage

1. Paste or type your text.
2. Click "Save" (or press Ctrl + S).
3. Click "Copy Link" and send it to anyone.

To make a new version of a bin, click "Duplicate & Edit" (or press Ctrl + D)
and save it again.

## Handy Extras

* "Copy Text" copies the whole text.
* "Just Text" opens it as plain text, without any styling.
* The language is detected automatically. To choose it yourself, change the
  extension at the end of the link, for example `.js`, `.py`, `.log`, or `.txt`.
* Click a line number to link to that line. Shift-click a second one to link to
  everything in between.
* Server logs, such as those of Minecraft, get their own colors for warnings and
  errors.
* AcroBin warns you before saving a text that seems to hold passwords, tokens,
  or IP addresses from a log, and can hide them for you. It can't recognize
  everything, so check it yourself too.
* On our Discord server, `/bin` turns a text or file into a link.

## Your Account

Log in with your Acro Network account to keep track of your bins. "My Bins"
lists them, and lets you delete them early. A bin saved while logged in shows
your name and avatar. You also need to be logged in to write comments.

## AcroBin Premium

With a license, your bins don't expire, and you can:

* change the text of a saved bin, with the same link
* give a bin a name and a link of your choice
* make a bin private, and invite people by username or email
* put several files into one bin
* have a bin deleted after someone else opens it once

When a license ends, your bins stay as they are for up to 7 days. After that,
names and custom links are reset, invitations are removed, and private bins can
only be opened by you. The bins are deleted 30 days later. We email you before.

## From the Console

Replace `<acrobin-url>` with the address of this site:

`curl --data-binary @file.txt <acrobin-url>/documents`

The response contains a key, like `{"key":"evuwatatojiruf",...}`. Your bin is then at
`<acrobin-url>/evuwatatojiruf`.

## Limits

A bin can hold up to 400,000 characters. Free bins are deleted 30 days after you
save them, so keep your own copy of anything important.

## Privacy

Public bins can be read by anyone with the link. We ask search engines not to
index bins of guests. Public bins saved while logged in may show up in search
results. See the [Privacy Policy](/privacy.md) and the [Terms](/terms.md).

Bins are encrypted on our server, but we can open them. Please don't post
passwords, tokens, or personal data.

## Credits

AcroBin is built on [haste-server](https://github.com/seejohnrun/haste-server),
an open source project under the MIT License.

* Original code: Copyright (c) 2011-2012 John Crepezzi <john.crepezzi@gmail.com>
* Original key design by Brian Dawson <bridawson@gmail.com>
