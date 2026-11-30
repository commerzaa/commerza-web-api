-- Admin panel, part 2 (needs admin_report_procs.sql). Source: affilate_procedures_tsql.sql. `create function`: fails, changing nothing, if one exists.
-- Writing functions: usp_excel_download_history (one log row), usp_update_member_status (block / unblock a member).
-- Apply: node scripts/apply-sql.js database/admin_report_procs2.sql

begin;

create function usp_wallet_type() returns table (twtid integer, wallettypename text, isvisible integer) language sql stable as $$
  select w.twtid::integer, w.wallettypename::text, w.isvisible::integer from tbl_wallettype w
$$;

create function usp_excel_download_history(id text default '0', downloadedfrom text default '', filename text default '', mode text default '1')
returns table (strresult text) language plpgsql as $$
begin
  if cmz_int($4) = 1 then
    insert into tbl_exceldownloadhistory (empid, downlaodfrom, downloadedon, filename) values (cmz_int($1), $2, fun_getcurrentdate(), $3);
  end if;
  return query select 'success'::text;
end $$;

create function usp_update_member_status(mode text default '', regno bigint default null, remark text default '', eid text default '0')
returns table (intresult integer) language plpgsql as $$
begin
  if upper($1) = 'ACTIVATE' then
    update member_master m set status = true where m.regno = $2;
    update member_login l set status = true where l.regno = $2;
    return query select 1;
  else
    update member_master m set status = false where m.regno = $2;
    return query select 2;
  end if;
end $$;

create type cmz_adm_comm_row as (rownumber bigint, processdate text, crdrtype text, cr_amount numeric, dr_amount numeric, remark text, old_bal numeric, balance numeric, username text,
  loginid text, mobile text, emailid text, cityname text, statename text, name text, particular text, totalcount bigint, cramount numeric, dramount numeric, avalibalefund numeric,
  grosscoinwallet numeric, usedcoinwallet numeric, grosscommissionwallet numeric, usedcommissionwallet numeric, availablecommissionwallet numeric, strresult text);
create function usp_commissiontransactionhistory(plid text default '0', searchfield text default '', searchvalue text default '', fromdate text default '', todate text default '',
  startrowindex text default '1', maxrows text default '2000', crdrtype text default '', trtype text default '6', orderbydate text default '', particular text default '')
returns setof cmz_adm_comm_row language sql stable as $$
  with me as (select coalesce((select m.regno from member_master m where m.regno = cmz_int($1)), 0) regno),
  f as (
    select s, m, row_number() over (order by case when lower(coalesce($10, '')) = 'asc' then s.processid end asc, case when lower(coalesce($10, '')) <> 'asc' then s.processid end desc) rn,
      count(*) over () cnt, sum(s.cr_amount) over () cr, sum(s.dr_amount) over () dr
    from money_statements s join member_master m on m.regno = s.regno cross join me
    where (s.cr_amount > 0 or s.dr_amount > 0) and (me.regno = 0 or s.regno = me.regno)
      and (coalesce($4, '') = '' and coalesce($5, '') = '' or s.processdate::date between cmz_report_date(coalesce(nullif($4, ''), $5)) and cmz_report_date(coalesce(nullif($5, ''), $4)))
      -- exact match here (LIKE without wildcards in the original)
      and (coalesce($2, '') = '' or coalesce($3, '') = '' or lower(case lower($2) when 'loginid' then m.loginid when 'username' then m.username when 'membername' then m.fname
        when 'mobileno' then m.mobile when 'emailid' then m.emailid when 'cityname' then m.cityname when 'statename' then m.statename else $3 end) = lower($3))
      and (coalesce($8, '') = '' or lower(s.crdrtype) = lower($8)) and (coalesce($11, '') = '' or s.type ilike '%' || $11 || '%')
      and (coalesce(cmz_int($9), 0) <= 0 or s.transactiontype <> cmz_int($9))
  ), w as (
    select coalesce(sum(p.availablecoinwallet), 0) a, coalesce(sum(p.grosscoinwallet), 0) b, coalesce(sum(p.used_coin_wallet), 0) c, coalesce(sum(p.netcommissionwallet), 0) d,
      coalesce(sum(p.usedcommissionwallet), 0) e, coalesce(sum(p.availablecommissionwallet), 0) g from member_performance p, me where p.regno = me.regno
  )
  select f.rn, regexp_replace(to_char((f.s).processdate, 'Mon FMDD YYYY FMHH12:MIAM'), '\s+', ' ', 'g'), (f.s).crdrtype::text, (f.s).cr_amount::numeric, (f.s).dr_amount::numeric,
    coalesce((f.s).remarks, '')::text, (f.s).old_bal::numeric, (f.s).balance::numeric, (f.m).username::text, (f.m).loginid::text, (f.m).mobile::text, (f.m).emailid::text,
    (f.m).cityname::text, (f.m).statename::text, (f.m).fname::text, (f.s).type::text, f.cnt, coalesce(f.cr, 0)::numeric, coalesce(f.dr, 0)::numeric, w.a, w.b, w.c, w.d, w.e, w.g, 'success'::text
  from f cross join w where cmz_adm_page($6, $7, f.rn) order by f.rn
$$;

-- PORT-NOTE: portal_master is read from this database (the original read Db_Shopping.dbo.PORTAL_MASTER), like the other ported procedures here.
-- PORT-NOTE: the page sends Membername / Mobileno, which the original ignored (it expected NAME / MOBILE); both work here.
create type cmz_adm_cp_row as (rownumber bigint, totalpoint numeric, income numeric, cpoint numeric, gernation numeric, purchase numeric, repurchase numeric, admin numeric, date timestamp,
  mid integer, merchantname text, address text, merchantmobile text, username text, name text, mobile text, emailid text, totalcount bigint);
create function sp_usermertant_cppointdistribute(regno text default '0', startrowindex text default '1', maxrows text default '1000', searchfield text default '', searchvalue text default '',
  fromdate text default '', todate text default '')
returns setof cmz_adm_cp_row language sql stable as $$
  with f as (
    select d, m, pm.companyname, pm.mobileno, row_number() over (order by d.cpdid desc) rn, count(*) over () cnt
    from tbl_cpointdistribute d join member_master m on m.regno = d.regno left join portal_master pm on pm.plid = d.mid
    where (coalesce(cmz_int($1), 0) <= 0 or d.regno = cmz_int($1)) and cmz_adm_search(m, case lower($4) when 'name' then 'membername' else $4 end, $5)
      and (coalesce($6, '') = '' and coalesce($7, '') = '' or d.date::date between cmz_report_date(coalesce(nullif($6, ''), $7)) and cmz_report_date(coalesce(nullif($7, ''), $6)))
  )
  select f.rn, coalesce((f.d).totalpoint, 0)::numeric, coalesce((f.d).income, 0)::numeric, coalesce((f.d).cpoint, 0)::numeric, coalesce((f.d).gernation, 0)::numeric,
    coalesce((f.d).purchase, 0)::numeric, coalesce((f.d).repurchase, 0)::numeric, coalesce((f.d).admin, 0)::numeric, coalesce((f.d).date, '1900-01-01')::timestamp,
    coalesce((f.d).mid, 0)::integer, coalesce(f.companyname, '')::text, ''::text, coalesce(f.mobileno, '')::text, coalesce((f.m).username, '')::text, coalesce((f.m).fname, '')::text,
    coalesce((f.m).mobile, '')::text, coalesce((f.m).emailid, '')::text, f.cnt
  from f where cmz_adm_page($2, $3, f.rn) order by f.rn
$$;

commit;
