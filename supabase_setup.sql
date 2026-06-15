create table if not exists budgets (
  id uuid default gen_random_uuid() primary key,
  month_key text unique not null,
  total numeric default 0,
  categories jsonb default '[]',
  created_at timestamptz default now()
);

create table if not exists transactions (
  id uuid default gen_random_uuid() primary key,
  month_key text not null,
  person text not null,
  type text not null check (type in ('expense','income')),
  amount numeric not null,
  category text default 'Other',
  note text default '',
  created_at timestamptz default now()
);

create index if not exists idx_transactions_month on transactions(month_key);
create index if not exists idx_budgets_month on budgets(month_key);
