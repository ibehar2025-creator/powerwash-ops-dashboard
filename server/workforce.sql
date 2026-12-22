alter table user_accounts add column if not exists worker_type text check(worker_type in ('employee','contractor'));
create table if not exists worker_changes (
 id bigserial primary key, person uuid not null references user_accounts,
 actor uuid not null references user_accounts, kind text not null check(kind in ('employee','contractor')),
 effective date not null, changed_at timestamptz not null default now()
);
create index if not exists worker_changes_person on worker_changes(person,effective,id);
create table if not exists handbook (
 doc text check(doc in ('protocol','policies')), version integer check(version>0),
 title text not null, body text not null check(length(trim(body)) between 1 and 120000),
 publisher uuid not null references user_accounts, published timestamptz not null default now(),
 primary key(doc,version)
);
create table if not exists handbook_opens (
 person uuid references user_accounts, doc text, version integer, opened timestamptz not null default now(),
 primary key(person,doc,version), foreign key(doc,version) references handbook
);
alter table handbook_opens enable row level security;
revoke all on handbook_opens from public,anon,authenticated;
create table if not exists handbook_signatures (
 person uuid references user_accounts, name text not null, doc text, version integer,
 signature text not null check(length(trim(signature)) between 2 and 150),
 signed timestamptz not null default now(), status text not null default 'acknowledged' check(status='acknowledged'),
 primary key(person,doc,version), foreign key(doc,version) references handbook
);
create table if not exists daily_work (
 person uuid references user_accounts, day date, minutes integer not null check(minutes between 0 and 1440),
 start_time time, end_time time, meal integer not null check(meal between 0 and 1440),
 extra integer not null check(extra between 0 and minutes), confirmed_zero boolean not null,
 submitted timestamptz not null default now(), reviewed timestamptz, reviewer uuid references user_accounts,
 revision integer not null default 1,
 check(minutes>0 or confirmed_zero), check((start_time is null)=(end_time is null)),
 check(minutes+meal<=1440), primary key(person,day)
);
create table if not exists wage_inputs (
 person uuid, day date, standard integer not null check(standard>=0), first_visit integer not null check(first_visit>=0),
 upsell integer not null check(upsell>=0), other integer not null check(other>=0), premium integer not null check(premium>=0),
 upsell_job text, evidence text not null check(length(trim(evidence)) between 1 and 1000),
 verified_by uuid not null references user_accounts, verified_at timestamptz not null default now(),
 source text not null, primary key(person,day), foreign key(person,day) references daily_work
);
-- Keep the verified seller's rate separate from later profile edits.
alter table wage_inputs add column if not exists upsell_rate numeric(6,4) check(upsell_rate between 0 and 1);
create table if not exists workforce_events (
 id bigserial primary key, person uuid not null references user_accounts, actor uuid not null references user_accounts,
 day date not null, action text not null, note text not null, snapshot jsonb not null, recorded timestamptz not null default now()
);
create index if not exists workforce_events_by_day on workforce_events(day,person);

alter table worker_changes enable row level security;
alter table handbook enable row level security;
alter table handbook_signatures enable row level security;
alter table daily_work enable row level security;
alter table wage_inputs enable row level security;
alter table workforce_events enable row level security;
revoke all on worker_changes,handbook,handbook_signatures,daily_work,wage_inputs,workforce_events from public,anon,authenticated;
