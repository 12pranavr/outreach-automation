-- Mail in a team inbox that matches no lead is forwarded to the owner by check-inbox, because nobody reads those
-- inboxes. owner@ and founder@yourcompany.com are the owner's own: he reads them himself (they are also forwarded
-- to the main Gmail), so on 20 Oct he asked to stop those alerts for them. Replies from leads there are still read,
-- stop the sequence and alert him. No new functions.

alter table accounts add column forward_unmatched boolean not null default true;
comment on column accounts.forward_unmatched is
  'check-inbox forwards mail that matches no lead to owner_alert_email (team inboxes nobody reads); false where the owner reads the inbox himself';
update accounts set forward_unmatched = false
 where email in ('owner@yourcompany.com', 'founder@yourcompany.com');
