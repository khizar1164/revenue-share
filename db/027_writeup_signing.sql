-- Write-ups signed on the Hub (Matthew, 10 Dec 2026).
--
-- "A lot of these write ups are easy to be missed in being presented for
-- different reasons. If a crew member needs written up, but arent scheduled
-- for the week, if they are scheduled only on a weekend when i am not here, or
-- if they are running late and they just get in the truck and leave."
--
-- So Matthew can send a write-up from the Write-ups page. The person reads it
-- on their own page and signs it by typing their name. Signing says they have
-- received it, not that they agree; they can add their own comment. The copy
-- they signed is kept as a PDF, exactly as it read.
--
-- One row per sending. A sending that was cancelled stays, so it can be seen
-- that one went out and was withdrawn; only one live sending per write-up.

begin;

create table if not exists writeup_signing (
  id               bigserial primary key,
  notice_id        bigint not null references discipline_notices (id) on delete cascade,
  employee_id      uuid   not null references employees (id) on delete cascade,
  /* the supervisor's three boxes, as sent; they do not change after sending */
  prior            text,
  required         text,
  comments         text,
  supervisor       text not null,
  sent_at          timestamptz not null default now(),
  nudged_at        timestamptz,            -- last Connecteam message
  nudges           int not null default 0,
  nudge_error      text,                   -- why the last one did not go
  viewed_at        timestamptz,            -- first opened on their page
  signed_at        timestamptz,
  signed_name      text,                   -- the name they typed
  employee_comments text,
  signed_ip        text,
  signed_agent     text,
  pdf              bytea,                  -- the copy they signed
  refused_at       timestamptz,            -- refused to sign, marked by the office
  refused_note     text,
  cancelled_at     timestamptz
);

create unique index if not exists writeup_signing_live
  on writeup_signing (notice_id) where cancelled_at is null;
create index if not exists writeup_signing_who
  on writeup_signing (employee_id, sent_at desc);

comment on table writeup_signing is
  'A write-up sent to someone to read and sign on their own Hub page. Signing '
  'acknowledges receipt; pdf is the copy as signed. Cancelled rows are kept.';

commit;
