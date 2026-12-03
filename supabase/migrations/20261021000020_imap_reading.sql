-- check-inbox also reads the Hostinger mailboxes (accounts.provider = 'smtp', owner@ and founder@yourcompany.com)
-- over IMAP: INBOX, Sent and Junk, read only (nothing is marked read or moved). This column is where it got to in each
-- folder: {"INBOX": {"validity": <UIDVALIDITY>, "uid": <last UID read>}, "INBOX.Sent": {...}, "INBOX.Junk": {...}}.
-- Null until the first run, which starts after the newest message in each folder, so old mail is never read or alerted
-- on. UIDs only count within one UIDVALIDITY; if the server renumbers a folder, the last two days are read again (the
-- events table keeps that from acting twice). No new functions.

alter table accounts add column imap_last_uid jsonb;
comment on column accounts.imap_last_uid is
  'IMAP reading cursor per folder (check-inbox, Hostinger mailboxes): {"<folder>": {"validity": UIDVALIDITY, "uid": last UID read}}; null = not read yet';
