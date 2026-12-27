-- Sizes (item, height, width, depth) and attachments (photos / PDF files) for project quotes
-- and order invoices.
-- 1. New columns. Existing quotes and orders simply have no sizes and no attachments.
-- 2. One new function that saves an order invoice with its sizes and attachments together.
--    It calls the existing create_order_invoice / update_order_invoice, which are NOT changed.
-- 3. A private file store. Only members of your business can open or add files.
-- Until this file is run the app keeps working and hides the new options.
-- Safe to run more than once.

alter table public.projects
  add column if not exists quote_sizes jsonb not null default '[]'::jsonb,
  add column if not exists attachments jsonb not null default '[]'::jsonb;
alter table public.walk_in_orders
  add column if not exists attachments jsonb not null default '[]'::jsonb;
alter table public.order_invoice_items
  add column if not exists size jsonb;

create or replace function public.save_order_invoice(
  p_order_id uuid,
  p_business_id uuid,
  p_invoice_date date,
  p_customer_name text,
  p_customer_phone text,
  p_details text,
  p_discount numeric,
  p_items jsonb,
  p_attachments jsonb
)
returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_order_id uuid;
begin
  if p_order_id is null then
    v_order_id := public.create_order_invoice(
      p_business_id => p_business_id, p_invoice_date => p_invoice_date,
      p_customer_name => p_customer_name, p_customer_phone => p_customer_phone,
      p_details => p_details, p_discount => p_discount, p_items => p_items);
  else
    v_order_id := public.update_order_invoice(
      p_order_id => p_order_id, p_invoice_date => p_invoice_date,
      p_customer_name => p_customer_name, p_customer_phone => p_customer_phone,
      p_details => p_details, p_discount => p_discount, p_items => p_items);
  end if;

  update public.order_invoice_items i
  set size = x.item->'size'
  from jsonb_array_elements(p_items) with ordinality as x(item, sort_order)
  where i.walk_in_order_id = v_order_id
    and i.sort_order = x.sort_order
    and jsonb_typeof(x.item->'size') = 'object';

  update public.walk_in_orders
  set attachments = coalesce(p_attachments, '[]'::jsonb)
  where id = v_order_id;
  return v_order_id;
end;
$$;
revoke all on function public.save_order_invoice(uuid,uuid,date,text,text,text,numeric,jsonb,jsonb) from public, anon;
grant execute on function public.save_order_invoice(uuid,uuid,date,text,text,text,numeric,jsonb,jsonb) to authenticated;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('job-attachments', 'job-attachments', false, 10485760, array['image/jpeg', 'application/pdf'])
on conflict (id) do nothing;

-- Files are stored as <business id>/<file id>.<jpg|pdf>. The "case" makes sure other
-- buckets' file names are never read as a business id.
drop policy if exists "Members view job attachments" on storage.objects;
create policy "Members view job attachments" on storage.objects
for select to authenticated
using (case when bucket_id = 'job-attachments' and name ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/'
  then private.is_business_member(split_part(name, '/', 1)::uuid) else false end);

drop policy if exists "Members add job attachments" on storage.objects;
create policy "Members add job attachments" on storage.objects
for insert to authenticated
with check (case when bucket_id = 'job-attachments' and name ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/'
  then private.is_business_member(split_part(name, '/', 1)::uuid, array['owner','manager','staff']) else false end);

notify pgrst, 'reload schema';
