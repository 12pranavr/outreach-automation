-- Hostinger mailboxes (20 Oct): owner@ and founder@yourcompany.com send automatically like every
-- other account, but over SMTP (smtp.hostinger.com:465) and IMAP (imap.hostinger.com:993) with the mailbox password
-- instead of Gmail's API. The password is a Supabase function secret named in password_secret; it is never stored
-- in a table. The main Gmail (main@example.com) is not involved.

alter table accounts add column provider text not null default 'gmail' check (provider in ('gmail', 'smtp'));
alter table accounts add column smtp_host text;
alter table accounts add column smtp_port int;
alter table accounts add column imap_host text;
alter table accounts add column imap_port int;
alter table accounts add column password_secret text;   -- name of the function secret holding the mailbox password
comment on column accounts.provider is 'gmail: Gmail API with an OAuth sign-in; smtp: SMTP to send, IMAP to read, with a password secret';
alter table accounts add constraint accounts_smtp_complete check (provider <> 'smtp' or (
  smtp_host is not null and smtp_port is not null and imap_host is not null and imap_port is not null and password_secret is not null));

insert into accounts (email, owner_name, owner_alert_email, signature_name, provider,
                      smtp_host, smtp_port, imap_host, imap_port, password_secret, status) values
  ('owner@yourcompany.com', 'the owner', 'owner@example.com', 'the owner', 'smtp',
   'smtp.hostinger.com', 465, 'imap.hostinger.com', 993, 'SMTP_OWNER_PASSWORD', 'pending_oauth'),
  ('founder@yourcompany.com', 'the owner', 'owner@example.com', 'the owner', 'smtp',
   'smtp.hostinger.com', 465, 'imap.hostinger.com', 993, 'SMTP_FOUNDER_PASSWORD', 'pending_oauth')
on conflict (email) do nothing;
