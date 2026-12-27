-- Edit purchases, cash purchases, supplier payments and bank entries, and keep attachments on vouchers.
-- 1. An attachments column on payments, purchases, job expenses and wage payments.
-- 2. New functions that edit a purchase, a supplier payment or a bank entry in ONE step, so stock,
--    bank balances and supplier balances always stay correct. If any rule fails, nothing changes.
-- Existing records and existing functions are not changed. Until this file is run the app keeps
-- working and hides the new options. Safe to run more than once.

alter table public.payments add column if not exists attachments jsonb not null default '[]'::jsonb;
alter table public.purchase_bills add column if not exists attachments jsonb not null default '[]'::jsonb;
alter table public.project_entries add column if not exists attachments jsonb not null default '[]'::jsonb;
alter table public.walk_in_order_entries add column if not exists attachments jsonb not null default '[]'::jsonb;
alter table public.labour_wage_settlements add column if not exists attachments jsonb not null default '[]'::jsonb;

-- ---------- Helpers ----------

create or replace function private.voucher_account_balance(p_business_id uuid, p_account_id uuid)
returns numeric language sql stable security invoker set search_path = '' as $$
  select a.opening_balance + coalesce(sum(case when p.to_account_id = a.id then p.amount else -p.amount end) filter (where p.id is not null), 0)
  from public.payment_accounts a
  left join public.payments p on p.business_id = a.business_id and (p.from_account_id = a.id or p.to_account_id = a.id)
  where a.id = p_account_id and a.business_id = p_business_id
  group by a.id, a.opening_balance;
$$;

-- An edit may not push an account below zero (or further below zero than it already was).
create or replace function private.check_voucher_account(p_business_id uuid, p_account_id uuid, p_before numeric)
returns void language plpgsql security invoker set search_path = '' as $$
declare v_after numeric; v_name text;
begin
  if p_account_id is null then return; end if;
  v_after := private.voucher_account_balance(p_business_id, p_account_id);
  if v_after < 0 and v_after < p_before then
    select a.name into v_name from public.payment_accounts a where a.id = p_account_id;
    raise exception 'Not enough money in %. This change would take it to Rs. %.', v_name, v_after;
  end if;
end;
$$;

-- What has been paid to a supplier so far, as recorded on the opening amount and the bills.
create or replace function private.supplier_paid_total(p_business_id uuid, p_supplier_id uuid)
returns numeric language sql stable security invoker set search_path = '' as $$
  select coalesce((select s.opening_amount_paid from public.suppliers s where s.id = p_supplier_id and s.business_id = p_business_id), 0)
    + coalesce((select sum(b.amount_paid) from public.purchase_bills b where b.supplier_id = p_supplier_id and b.business_id = p_business_id and b.status = 'Posted'), 0);
$$;

-- Spread the money paid to a supplier again: first payments made for one bill, then the opening
-- amount, then the oldest bills. This is the same order record_supplier_payment uses.
create or replace function private.reapply_supplier_payments(p_business_id uuid, p_supplier_id uuid, p_paid numeric)
returns void language plpgsql security invoker set search_path = '' as $$
declare v_left numeric := coalesce(p_paid, 0); v_apply numeric; v_bill record; v_opening numeric;
begin
  if v_left < 0 then raise exception 'The supplier payments do not add up. Nothing was changed.'; end if;
  update public.suppliers set opening_amount_paid = 0
  where id = p_supplier_id and business_id = p_business_id and opening_amount_paid <> 0;
  update public.purchase_bills set amount_paid = 0, payment_status = 'Unpaid'
  where supplier_id = p_supplier_id and business_id = p_business_id and status = 'Posted' and amount_paid <> 0;

  for v_bill in
    select b.id, b.total_amount, sum(p.amount) as linked
    from public.purchase_bills b
    join public.payments p on p.purchase_bill_id = b.id and p.payment_type = 'supplier_payment'
    where b.supplier_id = p_supplier_id and b.business_id = p_business_id and b.status = 'Posted'
    group by b.id, b.total_amount, b.bill_date, b.created_at
    order by b.bill_date, b.created_at, b.id
  loop
    v_apply := least(v_left, v_bill.linked, v_bill.total_amount);
    if v_apply > 0 then
      update public.purchase_bills set amount_paid = v_apply where id = v_bill.id;
      v_left := v_left - v_apply;
    end if;
  end loop;

  select s.opening_amount into v_opening from public.suppliers s where s.id = p_supplier_id and s.business_id = p_business_id;
  v_apply := least(v_left, greatest(0, coalesce(v_opening, 0)));
  if v_apply > 0 then
    update public.suppliers set opening_amount_paid = v_apply where id = p_supplier_id and business_id = p_business_id;
    v_left := v_left - v_apply;
  end if;

  for v_bill in
    select b.id, b.total_amount - b.amount_paid as due
    from public.purchase_bills b
    where b.supplier_id = p_supplier_id and b.business_id = p_business_id and b.status = 'Posted' and b.total_amount > b.amount_paid
    order by b.bill_date, b.created_at, b.id
  loop
    exit when v_left <= 0;
    v_apply := least(v_left, v_bill.due);
    update public.purchase_bills set amount_paid = amount_paid + v_apply where id = v_bill.id;
    v_left := v_left - v_apply;
  end loop;

  if v_left > 0 then
    raise exception 'This is Rs. % more than the supplier is owed. Lower the payments first.', v_left;
  end if;
  update public.purchase_bills
  set payment_status = case when amount_paid >= total_amount then 'Paid' when amount_paid > 0 then 'Partly Paid' else 'Unpaid' end
  where supplier_id = p_supplier_id and business_id = p_business_id and status = 'Posted'
    and payment_status is distinct from case when amount_paid >= total_amount then 'Paid' when amount_paid > 0 then 'Partly Paid' else 'Unpaid' end;
end;
$$;

create or replace function private.voucher_material_balance(p_business_id uuid, p_material_id uuid)
returns numeric language sql stable security invoker set search_path = '' as $$
  select (case when m.tracking_type = 'consumable' then m.opening_amount else m.opening_quantity end)
    + coalesce((
        select sum((case when mm.movement_type in ('purchase','adjustment_in','walk_in_return','project_return') then 1 else -1 end)
          * (case when m.tracking_type = 'consumable' then mm.quantity * mm.unit_cost else mm.quantity end))
        from public.material_movements mm where mm.material_id = m.id and mm.business_id = m.business_id), 0)
  from public.materials m where m.id = p_material_id and m.business_id = p_business_id;
$$;

-- ---------- Edit a purchase (credit or cash) ----------

create or replace function private.update_purchase_bill(
  p_bill_id uuid, p_supplier_id uuid, p_bill_date date, p_notes text, p_discount numeric,
  p_items jsonb, p_from_account_id uuid, p_cash_supplier_name text
)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_bill public.purchase_bills%rowtype; v_payment public.payments%rowtype;
  v_cash boolean; v_linked integer; v_supplier uuid; v_supplier_name text;
  v_subtotal numeric(16,2); v_discount numeric(16,2) := coalesce(p_discount, 0); v_total numeric(16,2);
  v_same boolean; v_before jsonb := '{}'::jsonb; v_row record; v_after numeric;
  v_paid_old numeric; v_paid_new numeric; v_from_before numeric;
begin
  select * into v_bill from public.purchase_bills b where b.id = p_bill_id and b.status = 'Posted' for update;
  if v_bill.id is null or not (select private.is_business_member(v_bill.business_id, array['owner','manager','staff'])) then
    raise exception 'The purchase is unavailable.';
  end if;
  if p_bill_date is null then raise exception 'Purchase date is required.'; end if;

  select s.name = 'Cash Purchase Supplier' into v_cash from public.suppliers s where s.id = v_bill.supplier_id;
  select count(*) into v_linked from public.payments p where p.purchase_bill_id = v_bill.id;
  v_cash := v_cash and v_linked > 0;
  if v_cash and v_linked > 1 then raise exception 'This cash purchase has more than one payment and cannot be edited here.'; end if;
  v_supplier := case when v_cash then v_bill.supplier_id else coalesce(p_supplier_id, v_bill.supplier_id) end;
  select s.name into v_supplier_name from public.suppliers s
  where s.id = v_supplier and s.business_id = v_bill.business_id and (s.active or s.id = v_bill.supplier_id);
  if v_supplier_name is null then raise exception 'Supplier is unavailable for this business.'; end if;
  if v_supplier <> v_bill.supplier_id and v_linked > 0 then
    raise exception 'A payment is linked to this purchase, so its supplier cannot be changed.';
  end if;
  -- Same locks as record_supplier_payment, always in the same order.
  perform pg_advisory_xact_lock(k) from (
    select distinct hashtextextended(v_bill.business_id::text || ':supplier:' || x::text, 20260829) as k
    from unnest(array[v_bill.supplier_id, v_supplier]) x order by 1
  ) locks;

  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'Add at least one material.';
  end if;
  if exists (
    select 1 from jsonb_to_recordset(p_items) x(material_id uuid, quantity numeric, unit_cost numeric, details text)
    left join public.materials m on m.id = x.material_id and m.business_id = v_bill.business_id
    where m.id is null or coalesce(x.quantity, 0) <= 0 or coalesce(x.unit_cost, 0) <= 0
      or (m.tracking_type = 'consumable' and x.quantity <> 1)
  ) then raise exception 'Every line needs a valid material and amount; consumables must use a single amount entry.'; end if;
  select sum(round(x.quantity * x.unit_cost, 2)) into v_subtotal
  from jsonb_to_recordset(p_items) x(material_id uuid, quantity numeric, unit_cost numeric, details text);
  if v_discount < 0 or v_discount >= v_subtotal then raise exception 'Discount must be zero or less than the subtotal.'; end if;
  v_total := v_subtotal - v_discount;

  -- Were the lines changed at all? If not, stock is left alone and only its date follows the purchase.
  select (
    select coalesce(jsonb_agg(l order by l::text), '[]') from (
      select jsonb_build_array(x.material_id, x.quantity::numeric(14,3), x.unit_cost::numeric(14,2), coalesce(trim(x.details), '')) l
      from jsonb_to_recordset(p_items) x(material_id uuid, quantity numeric, unit_cost numeric, details text)) n
  ) = (
    select coalesce(jsonb_agg(l order by l::text), '[]') from (
      select jsonb_build_array(i.material_id, i.quantity::numeric(14,3), i.unit_cost::numeric(14,2), coalesce(i.details, '')) l
      from public.purchase_bill_items i where i.purchase_bill_id = v_bill.id) o
  ) into v_same;

  v_paid_old := private.supplier_paid_total(v_bill.business_id, v_bill.supplier_id);
  if v_supplier <> v_bill.supplier_id then v_paid_new := private.supplier_paid_total(v_bill.business_id, v_supplier); end if;

  if not v_same then
    for v_row in
      select m.id from public.materials m
      where m.id in (select i.material_id from public.purchase_bill_items i where i.purchase_bill_id = v_bill.id
                     union select x.material_id from jsonb_to_recordset(p_items) x(material_id uuid))
      order by m.id for update
    loop
      v_before := v_before || jsonb_build_object(v_row.id::text, private.voucher_material_balance(v_bill.business_id, v_row.id));
    end loop;
    delete from public.material_movements mm where mm.purchase_bill_id = v_bill.id;
    delete from public.purchase_bill_items i where i.purchase_bill_id = v_bill.id;
  end if;

  update public.purchase_bills set
    supplier_id = v_supplier, bill_date = p_bill_date, notes = nullif(trim(coalesce(p_notes, '')), ''),
    subtotal = v_subtotal, discount = v_discount, total_amount = v_total, amount_paid = 0, payment_status = 'Unpaid',
    cash_supplier_name = case when v_cash then nullif(trim(coalesce(p_cash_supplier_name, '')), '') else cash_supplier_name end
  where id = v_bill.id;

  if v_same then
    update public.material_movements mm set movement_date = p_bill_date, supplier_id = v_supplier, supplier_name = v_supplier_name
    where mm.purchase_bill_id = v_bill.id;
  else
    insert into public.purchase_bill_items (business_id, purchase_bill_id, material_id, quantity, unit_cost, details)
    select v_bill.business_id, v_bill.id, x.material_id, x.quantity, x.unit_cost, nullif(trim(coalesce(x.details, '')), '')
    from jsonb_to_recordset(p_items) x(material_id uuid, quantity numeric, unit_cost numeric, details text);
    for v_row in select m.id, m.name from public.materials m where v_before ? m.id::text loop
      v_after := private.voucher_material_balance(v_bill.business_id, v_row.id);
      if v_after < 0 and v_after < (v_before ->> v_row.id::text)::numeric then
        raise exception '% from this purchase has already been used. Its stock would be short by %.', v_row.name, trim_scale(-v_after);
      end if;
    end loop;
  end if;

  if v_cash then
    select * into v_payment from public.payments p where p.purchase_bill_id = v_bill.id for update;
    if not exists (select 1 from public.payment_accounts a where a.id = p_from_account_id and a.business_id = v_bill.business_id
                   and (a.active or a.id = v_payment.from_account_id)) then
      raise exception 'The payment account is unavailable.';
    end if;
    perform 1 from public.payment_accounts a where a.id in (v_payment.from_account_id, p_from_account_id) order by a.id for update;
    v_from_before := private.voucher_account_balance(v_bill.business_id, p_from_account_id);
    update public.payments set payment_date = p_bill_date, from_account_id = p_from_account_id, amount = v_total,
      notes = nullif(trim(coalesce(p_notes, '')), '')
    where id = v_payment.id;
    perform private.check_voucher_account(v_bill.business_id, p_from_account_id, v_from_before);
    v_paid_old := v_paid_old - v_payment.amount + v_total;
  end if;

  perform private.reapply_supplier_payments(v_bill.business_id, v_bill.supplier_id, v_paid_old);
  if v_supplier <> v_bill.supplier_id then
    perform private.reapply_supplier_payments(v_bill.business_id, v_supplier, v_paid_new);
  end if;
  return v_bill.id;
end;
$$;

-- ---------- Edit a supplier payment ----------

create or replace function private.update_supplier_payment(
  p_payment_id uuid, p_supplier_id uuid, p_payment_date date, p_from_account_id uuid, p_amount numeric, p_description text
)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_payment public.payments%rowtype; v_supplier uuid; v_before numeric; v_paid_old numeric; v_paid_new numeric;
begin
  select * into v_payment from public.payments p where p.id = p_payment_id and p.payment_type = 'supplier_payment' for update;
  if v_payment.id is null or not (select private.is_business_member(v_payment.business_id, array['owner','manager','staff'])) then
    raise exception 'The supplier payment is unavailable.';
  end if;
  if p_payment_date is null or coalesce(p_amount, 0) <= 0 then
    raise exception 'Payment date and an amount greater than zero are required.';
  end if;
  if exists (select 1 from public.suppliers s where s.id = v_payment.supplier_id and s.name = 'Cash Purchase Supplier') then
    raise exception 'This payment belongs to a cash purchase. Edit the cash purchase instead.';
  end if;
  v_supplier := coalesce(p_supplier_id, v_payment.supplier_id);
  if v_supplier <> v_payment.supplier_id and v_payment.purchase_bill_id is not null then
    raise exception 'This payment is linked to one purchase, so its supplier cannot be changed.';
  end if;
  if not exists (select 1 from public.suppliers s where s.id = v_supplier and s.business_id = v_payment.business_id
                 and (s.active or s.id = v_payment.supplier_id) and s.name <> 'Cash Purchase Supplier') then
    raise exception 'The supplier is unavailable.';
  end if;
  if not exists (select 1 from public.payment_accounts a where a.id = p_from_account_id and a.business_id = v_payment.business_id
                 and (a.active or a.id = v_payment.from_account_id)) then
    raise exception 'The payment account is unavailable.';
  end if;
  perform 1 from public.payment_accounts a where a.id in (v_payment.from_account_id, p_from_account_id) order by a.id for update;
  perform pg_advisory_xact_lock(k) from (
    select distinct hashtextextended(v_payment.business_id::text || ':supplier:' || x::text, 20260829) as k
    from unnest(array[v_payment.supplier_id, v_supplier]) x order by 1
  ) locks;

  v_before := private.voucher_account_balance(v_payment.business_id, p_from_account_id);
  v_paid_old := private.supplier_paid_total(v_payment.business_id, v_payment.supplier_id) - v_payment.amount;
  if v_supplier <> v_payment.supplier_id then
    v_paid_new := private.supplier_paid_total(v_payment.business_id, v_supplier) + p_amount;
  else
    v_paid_old := v_paid_old + p_amount;
  end if;

  update public.payments set supplier_id = v_supplier, payment_date = p_payment_date, from_account_id = p_from_account_id,
    amount = p_amount, description = left(coalesce(nullif(trim(coalesce(p_description, '')), ''), 'Supplier payment'), 240)
  where id = v_payment.id;
  perform private.check_voucher_account(v_payment.business_id, p_from_account_id, v_before);
  perform private.reapply_supplier_payments(v_payment.business_id, v_payment.supplier_id, v_paid_old);
  if v_supplier <> v_payment.supplier_id then
    perform private.reapply_supplier_payments(v_payment.business_id, v_supplier, v_paid_new);
  end if;
  return v_payment.id;
end;
$$;

-- ---------- Edit a cash withdrawal, cash deposit or bank transfer ----------

create or replace function private.update_bank_transfer(
  p_payment_id uuid, p_payment_date date, p_from_account_id uuid, p_to_account_id uuid, p_amount numeric, p_description text
)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_payment public.payments%rowtype; v_before jsonb := '{}'::jsonb; v_id uuid;
begin
  select * into v_payment from public.payments p where p.id = p_payment_id and p.payment_type = 'transfer' for update;
  if v_payment.id is null or not (select private.is_business_member(v_payment.business_id, array['owner','manager','staff'])) then
    raise exception 'The bank entry is unavailable.';
  end if;
  if p_payment_date is null or coalesce(p_amount, 0) <= 0 then raise exception 'Date and an amount greater than zero are required.'; end if;
  if char_length(trim(coalesce(p_description, ''))) < 1 then raise exception 'Details are required.'; end if;
  if p_from_account_id is null or p_to_account_id is null or p_from_account_id = p_to_account_id then
    raise exception 'Choose two different accounts for a transfer.';
  end if;
  if (select count(*) from public.payment_accounts a where a.id in (p_from_account_id, p_to_account_id) and a.business_id = v_payment.business_id
      and (a.active or a.id in (v_payment.from_account_id, v_payment.to_account_id))) <> 2 then
    raise exception 'One of the accounts is unavailable.';
  end if;
  for v_id in select a.id from public.payment_accounts a
    where a.id in (v_payment.from_account_id, v_payment.to_account_id, p_from_account_id, p_to_account_id) order by a.id for update
  loop
    v_before := v_before || jsonb_build_object(v_id::text, private.voucher_account_balance(v_payment.business_id, v_id));
  end loop;
  update public.payments set payment_date = p_payment_date, from_account_id = p_from_account_id, to_account_id = p_to_account_id,
    amount = p_amount, description = left(trim(p_description), 240)
  where id = v_payment.id;
  for v_id in select k::uuid from jsonb_object_keys(v_before) k loop
    perform private.check_voucher_account(v_payment.business_id, v_id, (v_before ->> v_id::text)::numeric);
  end loop;
  return v_payment.id;
end;
$$;

-- ---------- Attachments on any voucher ----------

create or replace function private.set_voucher_attachments(p_kind text, p_id uuid, p_attachments jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_business uuid; v_files jsonb := coalesce(p_attachments, '[]'::jsonb);
begin
  if jsonb_typeof(v_files) <> 'array' or jsonb_array_length(v_files) > 6 then raise exception 'You can attach up to 6 files.'; end if;
  case p_kind
    when 'payment' then select t.business_id into v_business from public.payments t where t.id = p_id;
    when 'purchase' then select t.business_id into v_business from public.purchase_bills t where t.id = p_id;
    when 'project_entry' then select t.business_id into v_business from public.project_entries t where t.id = p_id;
    when 'order_entry' then select t.business_id into v_business from public.walk_in_order_entries t where t.id = p_id;
    when 'wage' then select t.business_id into v_business from public.labour_wage_settlements t where t.id = p_id;
    else raise exception 'Unknown entry type.';
  end case;
  if v_business is null or not (select private.is_business_member(v_business, array['owner','manager','staff'])) then
    raise exception 'The entry is unavailable.';
  end if;
  -- Every file must sit in this business's own folder.
  if exists (select 1 from jsonb_array_elements(v_files) f where split_part(coalesce(f ->> 'path', ''), '/', 1) <> v_business::text) then
    raise exception 'An attachment does not belong to this business.';
  end if;
  case p_kind
    when 'payment' then update public.payments set attachments = v_files where id = p_id;
    when 'purchase' then update public.purchase_bills set attachments = v_files where id = p_id;
    when 'project_entry' then update public.project_entries set attachments = v_files where id = p_id;
    when 'order_entry' then update public.walk_in_order_entries set attachments = v_files where id = p_id;
    when 'wage' then update public.labour_wage_settlements set attachments = v_files where id = p_id;
  end case;
  return p_id;
end;
$$;

-- ---------- What the app calls ----------

create or replace function public.update_purchase_bill(p_bill_id uuid, p_supplier_id uuid, p_bill_date date, p_notes text, p_discount numeric, p_items jsonb, p_from_account_id uuid, p_cash_supplier_name text)
returns uuid language sql security invoker set search_path = '' as $$
  select private.update_purchase_bill(p_bill_id, p_supplier_id, p_bill_date, p_notes, p_discount, p_items, p_from_account_id, p_cash_supplier_name);
$$;
create or replace function public.update_supplier_payment(p_payment_id uuid, p_supplier_id uuid, p_payment_date date, p_from_account_id uuid, p_amount numeric, p_description text)
returns uuid language sql security invoker set search_path = '' as $$
  select private.update_supplier_payment(p_payment_id, p_supplier_id, p_payment_date, p_from_account_id, p_amount, p_description);
$$;
create or replace function public.update_bank_transfer(p_payment_id uuid, p_payment_date date, p_from_account_id uuid, p_to_account_id uuid, p_amount numeric, p_description text)
returns uuid language sql security invoker set search_path = '' as $$
  select private.update_bank_transfer(p_payment_id, p_payment_date, p_from_account_id, p_to_account_id, p_amount, p_description);
$$;
create or replace function public.set_voucher_attachments(p_kind text, p_id uuid, p_attachments jsonb)
returns uuid language sql security invoker set search_path = '' as $$
  select private.set_voucher_attachments(p_kind, p_id, p_attachments);
$$;

do $$
declare f text;
begin
  -- Helpers are for these functions only.
  foreach f in array array[
    'private.voucher_account_balance(uuid,uuid)', 'private.check_voucher_account(uuid,uuid,numeric)',
    'private.supplier_paid_total(uuid,uuid)', 'private.reapply_supplier_payments(uuid,uuid,numeric)',
    'private.voucher_material_balance(uuid,uuid)'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  foreach f in array array[
    'update_purchase_bill(uuid,uuid,date,text,numeric,jsonb,uuid,text)',
    'update_supplier_payment(uuid,uuid,date,uuid,numeric,text)',
    'update_bank_transfer(uuid,date,uuid,uuid,numeric,text)',
    'set_voucher_attachments(text,uuid,jsonb)'
  ] loop
    execute format('revoke all on function private.%s from public, anon', f);
    execute format('revoke all on function public.%s from public, anon', f);
    execute format('grant execute on function private.%s to authenticated', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end;
$$;

notify pgrst, 'reload schema';
