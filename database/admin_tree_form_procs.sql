-- Admin panel trees and forms: PostgreSQL ports. Source: affilate_procedures_tsql.sql. `create function`: fails, changing nothing, if one exists.
-- Needs member_community_procs.sql (cmz_leveltree), admin_logout_procs.sql, admin_report_procs.sql.
-- Writing functions: spcreateeditrole, usp_add_update_delete_employee, usp_create_new_pin, usp_changepasswordhistory.
-- Apply: node scripts/apply-sql.js database/admin_tree_form_procs.sql

begin;

-- ---------------------------------------------------------------------------------------------------- USP_BINARYTREE
-- PORT-NOTE: modes 1/2 LEFT JOIN the sponsor (a root without a sponsor was only shown when REGNO = 1).
-- PORT-NOTE: CURRENT_LPV/RPV: the original kept one arbitrary day of the per-day sums; here the sum of all days.
create type cmz_adm_binary_row as (regno bigint, loginid text, emailid text, name text, spid text, spname text, ppv numeric, active boolean, imagename text, total_lpv numeric,
  total_rpv numeric, paidpv numeric, username text, spusername text, regdate text, doc text, pbv numeric, dlbv numeric, drbv numeric, gender text, totalleftcount bigint,
  totalrightcount bigint, totalleftdeactivecount bigint, totalrightactivecount bigint, totalrightmember bigint, totalleftmember bigint, memstatus boolean, paidbv numeric,
  flushbv numeric, current_lpv numeric, current_rpv numeric, leftid text, rightid text, side integer);
create function usp_binarytree(regno text default '0', username text default '', mode text default '2') returns setof cmz_adm_binary_row language plpgsql stable as $$
declare
  v_regno bigint := coalesce(cmz_int($1), 0);
  v_mode integer := coalesce(cmz_int($3), 2);
  v_login varchar;
  r cmz_adm_binary_row;
  n integer := 0;
begin
  if v_mode = 0 then
    for r.regno in select m.regno from member_master m where lower(m.username) = lower($2) loop return next r; end loop;
  elsif v_mode in (1, 2) then
    select m.loginid into v_login from member_master m where m.regno = v_regno;
    for r.regno, r.loginid, r.username, r.name, r.spusername, r.imagename, r.memstatus, r.active, r.total_lpv, r.total_rpv, r.leftid, r.rightid, r.side in
      select m.regno, m.loginid, m.username, m.fname, coalesce(s.username, ''), coalesce(m.imagename, ''), m.status, m.active, coalesce(p.tlbv, 0), coalesce(p.trbv, 0),
             coalesce(m.leftid, '0'), coalesce(m.rightid, '0'), m.side
      from member_master m join member_performance p on p.regno = m.regno left join member_master s on s.loginid = m.sponserid
      where (v_mode = 1 and m.regno = v_regno) or (v_mode = 2 and m.rootid = v_login and v_login <> '' and m.regno <> v_regno) order by m.side, m.regno
    loop
      n := n + 1;
      if v_mode = 2 and n = 1 and r.side = 2 and (select count(*) from member_master c join member_performance cp on cp.regno = c.regno where c.rootid = v_login and c.regno <> v_regno) = 1 then
        return next row(0, '', null, '', null, null, null, true, '/images/grey-user.png', 0, 0, null, 'VACANT', '', null, null, null, null, null, null, null, null, null, null, null, null,
                        true, null, null, null, null, '0', '0', 1)::cmz_adm_binary_row;
        n := n + 1;
      end if;
      return next r;
    end loop;
    if v_mode = 2 and n = 1 then
      return next row(0, '', null, '', null, null, null, true, '/images/grey-user.png', 0, 0, null, 'VACANT', '', null, null, null, null, null, null, null, null, null, null, null, null,
                      true, null, null, null, null, '0', '0', 2)::cmz_adm_binary_row;
    end if;
  elsif v_mode = 3 then
    return query
    with me as (select * from member_master m where lower(m.username) = lower($2) limit 1),
    d as (select b.leg, coalesce(x.active, false) act, x.regno from me, cmz_binary_downline(me.loginid) b join member_master x on x.loginid = b.loginid),
    cur as (select d.leg, sum(t.package_salesvolume_without_tax) v from d join tbl_tempdirectincomedistribution t on t.regno = d.regno where t.isactive::integer = 1 group by d.leg)
    select me.regno, me.loginid::text, coalesce(me.emailid, '')::text, cmz_adm_name(me::member_master), coalesce(s.loginid, '')::text,
      case when s.regno is null then '' else cmz_adm_name(s) end, p.ppv::numeric, me.active, me.imagename::text, coalesce(p.tlbv, 0)::numeric, coalesce(p.trbv, 0)::numeric,
      coalesce(p.paidbv, 0)::numeric, me.username::text, coalesce(s.username, '')::text, to_char(me.regdate, 'DD-MM-YYYY'), to_char(me.doc, 'DD-MM-YYYY'), p.pbv::numeric, p.dlbv::numeric,
      p.drbv::numeric, case me.gender when 1 then 'MALE' when 0 then 'FEMALE' end,
      (select count(*) from d where d.leg = 1 and not d.act), (select count(*) from d where d.leg = 2 and not d.act), (select count(*) from d where d.leg = 1 and d.act),
      (select count(*) from d where d.leg = 2 and d.act), (select count(*) from d where d.leg = 2), (select count(*) from d where d.leg = 1), me.status, p.paidbv::numeric, p.flushbv::numeric,
      coalesce((select v from cur where leg = 1), 0)::numeric, coalesce((select v from cur where leg = 2), 0)::numeric, me.leftid::text, me.rightid::text, me.side
    from me left join member_performance p on p.loginid = me.loginid left join member_master s on s.loginid = me.sponserid;
  end if;
end $$;

-- --------------------------------------------------------------------------------------------------- level / matrix trees
create function usp_createautomatrixtree(plid text default '1', username text default '', mode text default '4', loginid text default '') returns setof cmz_leveltree_row
language sql stable as $$
  select * from cmz_leveltree('tbl_auto_fill_matrix_with_cross_legmemberstatus', coalesce(cmz_int($1), 0), $2, case coalesce(cmz_int($3), 4) when 3 then 5 else coalesce(cmz_int($3), 4) end)
$$;
create function usp_createleveltreematrix_level_re_joining(plid text default '2', username text default '', mode text default '5', loginid text default '') returns setof cmz_leveltree_row
language sql stable as $$
  select * from cmz_leveltree('tbl_auto_fill_matrix_with_cross_legmemberstatus_newjoining', coalesce(cmz_int($1), 0), $2, coalesce(cmz_int($3), 5))
$$;
-- Only mode 1 (user name -> REGNO) is called by the admin panel.
create function usp_createleveltree(plid text default '1', username text default '', mode text default '2') returns table ("regno" bigint) language sql stable as $$
  select m.regno from member_master m where cmz_int($3) = 1 and lower(m.username) = lower($2)
$$;

-- -------------------------------------------------------------------------------------------------------------- roles
create function usp_rolelist(rid text default '0', eid text default '0')
returns table (rownumber bigint, mid integer, mainmenutitle text, mainhref text, aiclass text, bclass text, displayorder integer, sid integer, submenutitle text, subhref text, active boolean,
  userright_isedit integer, isdowanload integer, mainmenuview integer, mainmenuedit boolean, submenuview boolean, submenuedit boolean, submenuchecked bigint, submenueditcount integer, isexcelvisible integer)
language sql stable as $$
  with mine as (
    select r.rid from tbl_employee_master e cross join lateral unnest(string_to_array(e.totalroles, '^')) n(x) join tbl_rolemaster r on r.rolename = n.x where e.emp_id = cmz_int($2)
  )
  select row_number() over (order by mm.displayorder, mm.mid, sm.displayorder), mm.mid, mm.title::text, mm.herf::text, mm.aiclass::text, mm.bclass::text, sm.displayorder, coalesce(sm.sid, 0),
    coalesce(sm.title, '')::text, coalesce(sm.herf, '')::text, sr.id is not null, coalesce(sr.isedit, 0)::integer, coalesce(sr.isdowanload, 0),
    case when mm.ischecked then 1 else (select count(*)::integer from tbl_submenurole x where x.mid = 10 and x.active = 1 and x.sid = 0) end, mm.isedit, coalesce(sm.ischecked, false), sm.isedit,
    (select count(*) from tbl_submenurole x where x.rid = cmz_int($1) and x.status = 1), 0, coalesce(sm.isexcelvisible, 0)
  from tbl_mainmenu mm
  left join tbl_submenu sm on sm.mid = mm.mid
  left join lateral (select s.id, s.isedit, s.isdowanload from tbl_submenurole s where s.rid = cmz_int($1) and s.active = 1 and s.mid = mm.mid and s.sid = sm.sid order by s.id desc limit 1) sr on true
  where mm.status = true and coalesce(sm.status, true) = true
    and (cmz_int($2) = 1 or (mm.mid in (select x.mid from tbl_mainmenurole x join mine on mine.rid = x.rid where x.status = 1)
                         and sm.sid in (select x.sid from tbl_submenurole x join mine on mine.rid = x.rid where x.status = 1)))
  order by 1
$$;

-- PORT-NOTE: mode 2 (rename in tbl_users) has no caller. COLLECTIONOFID = "mid,sid,isEdit,isDownload|..." (ADD_UPDATE_DELETE_TBL_SUBMENUROLE is inlined).
create function spcreateeditrole(emp_id text default '0', rid text default '0', rolename text default '', roledesc text default '', collectionofid text default '', mode text default '1',
  chagestates text default '0') returns table (strresult text) language plpgsql as $$
declare
  v_emp integer := coalesce(cmz_int($1), 0);
  v_rid integer := coalesce(cmz_int($2), 0);
  v_result text;
  p text[];
  item text;
  v_mid integer; v_sid integer;
begin
  if v_rid = 0 then
    if exists (select 1 from tbl_rolemaster r where lower(r.rolename) = lower($3)) then
      return query select 'error^Duplicate'::text; return;
    end if;
    insert into tbl_rolemaster (rolename, description, date, status, createdby_employee) values ($3, coalesce($4, ''), fun_getcurrentdate(), 1, v_emp) returning tbl_rolemaster.rid into v_rid;
    v_result := 'success^Add^' || v_rid;
  elsif coalesce(cmz_int($7), 0) > 0 then
    update tbl_rolemaster r set updateddate = fun_getcurrentdate(), updatedby_employee = v_emp, status = case when r.status = 0 then 1 else 0 end where r.rid = v_rid
      returning case when r.status = 1 then 'success^Update^Active' else 'success^Update^Deactive' end into v_result;
    return query select coalesce(v_result, 'error^error'); return;
  else
    update tbl_rolemaster r set rolename = $3, description = coalesce($4, ''), updateddate = fun_getcurrentdate(), status = 1, updatedby_employee = v_emp where r.rid = v_rid;
    v_result := 'success^Update^' || v_rid;
  end if;

  update tbl_mainmenurole m set status = 0 where m.rid = v_rid;
  update tbl_submenurole s set status = 0, isedit = 0, isdowanload = 0, active = 0 where s.rid = v_rid;
  foreach item in array string_to_array(coalesce($5, ''), '|') loop
    p := string_to_array(item, ',');
    v_mid := coalesce(cmz_int(p[1]), 0); v_sid := coalesce(cmz_int(p[2]), 0);
    continue when v_mid <= 0;
    update tbl_mainmenurole m set status = 1, updatedate = fun_getcurrentdate() where m.mid = v_mid and m.rid = v_rid;
    if not found then insert into tbl_mainmenurole (rid, mid, createdate, updatedate, status) values (v_rid, v_mid, fun_getcurrentdate(), fun_getcurrentdate(), 1); end if;
    update tbl_submenurole s set status = case when v_sid > 0 then 1 else 0 end, isedit = case when v_sid > 0 then coalesce(cmz_int(p[3]), 0) else 0 end,
      isdowanload = case when v_sid > 0 then coalesce(cmz_int(p[4]), 0) else 0 end, updatedate = fun_getcurrentdate(), active = 1 where s.mid = v_mid and s.rid = v_rid and s.sid = v_sid;
    if not found then
      insert into tbl_submenurole (rid, mid, sid, createdate, updatedate, status, isedit, isdowanload, active) values (v_rid, v_mid, v_sid, fun_getcurrentdate(), fun_getcurrentdate(),
        case when v_sid > 0 then 1 else 0 end, case when v_sid > 0 then coalesce(cmz_int(p[3]), 0) else 0 end, case when v_sid > 0 then coalesce(cmz_int(p[4]), 0) else 0 end, 1);
    end if;
  end loop;
  return query select v_result;
end $$;

-- ---------------------------------------------------------------------------------------------------------- employees
create type cmz_adm_empdetail_row as (emp_id integer, emp_code text, emp_loginid text, emp_password text, emp_name text, emp_mobile text, emp_email text, emp_panno text, totalroles text,
  dashboard_role text, active boolean, isdelete boolean, whitelist_ip text, loginavaliable_fromtime text, loginavaliable_totime text, loginavaliable_allways integer, qrcodeisactive boolean);
create function usp_newregistered_memberdetails(mode text default '0', emp_id text default '') returns setof cmz_adm_empdetail_row language sql stable as $$
  select e.emp_id, e.emp_code::text, e.emp_loginid::text, e.emp_password::text, e.emp_name::text, e.emp_mobile::text, e.emp_email::text, e.emp_panno::text, e.totalroles,
    e.dashboard_role::text, e.active, e.isdelete, coalesce(e.whitelist_ip, '')::text, coalesce(e.loginavaliable_fromtime, '')::text, coalesce(e.loginavaliable_totime, '')::text,
    coalesce(e.loginavaliable_allways, 0), coalesce(e.qrcodeisactive, false)
  from tbl_employee_master e where cmz_int($1) in (1, 2) and coalesce($2, '') <> '' and lower(e.emp_code) = lower($2)
$$;

create function usp_add_update_delete_employee(totalroles text default '', emp_id text default '0', emp_password text default '', emp_name text default '', emp_email text default '',
  emp_mobile text default '', emp_panno text default '', emp_image text default '', emp_code text default '', intflag text default '0', ext text default '', maxlimit text default '0',
  dashboardroles text default '', whitelist_ip text default '', loginavaliable_fromtime text default '', loginavaliable_totime text default '', loginavaliable_allways text default '0',
  status text default '0', createdbyid text default '0') returns table (strresult text) language plpgsql as $$
declare
  v_id integer := coalesce(cmz_int($2), 0);
  v_flag integer := coalesce(cmz_int($10), 0);
  v_limit numeric := coalesce(nullif($12, '')::numeric, 0);
  v_image text := case when coalesce($8, '') <> '' then coalesce($9, '') || '.' || coalesce($11, '') else '' end;
  v_roles text; v_dash text;
begin
  if coalesce($4, '') = '' then return query select 'error^Please enter employee name !'::text; return; end if;
  if v_id = 0 and v_flag = 0 and coalesce(cmz_int($19), 0) <> 0 then
    select string_agg(r.rolename, '^' order by r.rid) into v_roles from tbl_rolemaster r where r.rid::text = any(string_to_array($1, '^')) and r.status = 1;
    select string_agg(r.rolename, '^' order by r.dbrid) into v_dash from tbl_dashboardrole r where r.dbrid::text = any(string_to_array($13, '^')) and r.status = 1;
    if coalesce(v_roles, '') = '' then return query select 'error^Please select at least one role !'::text; return; end if;
    -- PORT-NOTE: the form's code is max(emp_id)+1 at page load; two open forms would create the same login. Refused here.
    if exists (select 1 from tbl_employee_master e where lower(e.emp_loginid) = lower($9) or lower(e.emp_code) = lower($9)) then return query select 'Duplicate^'::text; return; end if;
    select coalesce(max(e.emp_id), 0) + 1 into v_id from tbl_employee_master e;
    insert into tbl_employee_master (emp_id, emp_code, emp_loginid, emp_password, emp_name, emp_email, emp_mobile, emp_panno, emp_image, createdate, emp_lastlogin, active, isdelete,
      current_balance, totalroles, maxlimit, availablelimit, dashboard_role, whitelist_ip, loginavaliable_fromtime, loginavaliable_totime, loginavaliable_allways, creadtedby_id, qrcodeisactive)
    values (v_id, $9, $9, $3, $4, $5, $6, coalesce($7, ''), v_image, fun_getcurrentdate(), fun_getcurrentdate(), true, false, 0, v_roles, v_limit, v_limit, coalesce(v_dash, ''),
      coalesce($14, ''), coalesce($15, ''), coalesce($16, ''), coalesce(cmz_int($17), 0), cmz_int($19), false);
    return query select 'success^Added New^' || $9 || '^' || $3;
  elsif v_flag = 1 and v_id <> 0 then
    update tbl_employee_master e set emp_name = $4, emp_email = $5, emp_mobile = $6, emp_panno = coalesce($7, ''), emp_image = v_image, emp_password = $3, totalroles = $1, maxlimit = v_limit,
      dashboard_role = $13, whitelist_ip = coalesce($14, ''), loginavaliable_fromtime = coalesce($15, ''), loginavaliable_totime = coalesce($16, ''),
      loginavaliable_allways = coalesce(cmz_int($17), 0), active = coalesce(cmz_int($18), 0) = 1 where e.emp_id = v_id;
    return query select 'success^Updated^' || v_id || '^' || v_image;
  else
    return query select 'success'::text;
  end if;
end $$;

-- ------------------------------------------------------------------------------------------------------ packages (kits)
create type cmz_adm_kit_row as (kid integer, pcode text, title text, mininvestment numeric, maxinvestment numeric, subscriptiondetails text, isactive integer, noofdaysforactivation integer,
  packagecolor text, amountcolor text, mrp numeric, service_tax_per numeric, istrailsubscription integer, purchasepricetype integer, image text, price numeric, netpayable numeric,
  directincome numeric, type text);
create function usp_editpackage(kid text default '1') returns setof cmz_adm_kit_row language sql stable as $$
  select k.kid, s.productcode::text, s.subscriptiondetails_title::text, s.mininvestment, s.maxinvestment, s.subscriptiondetails, s.isactive, s.noofdaysforidactivation, s.packagecolor::text,
    s.amountcolor::text, coalesce(s.mrp, 0), coalesce(s.service_tax_per, 0), s.istrailsubscription, s.purchasepricetype, k.image::text, s.price, s.netpayable,
    d.referralincomepercentage::numeric, k.type::text
  -- the original fills NAME with SUBSCRIPTIONHEADING and returns it as TITLE
  from kit_master k join (select x.*, x.subscriptionheading subscriptiondetails_title from tbl_subscriptionmaster x) s on s.tsmid = k.kid
  join tbl_roimaster r on r.tsmid = s.tsmid join tbl_direct_income_slab d on d.kid = k.kid
  where coalesce(cmz_int($1), 0) = 0 or k.kid = cmz_int($1) order by k.kid desc
$$;

create function usp_create_new_pin(mode text default '', kid text default '0', pcode text default '', title text default '', mininvestment text default '0', maxinvestment text default '0',
  subscriptiondetails text default '', isactive text default '0', packagecolor text default '', amountcolor text default '', mrp text default '0', image text default '',
  service_tax_per text default '0', iscompound text default '0', packageype text default '0', pautocode text default '', purchasepricetype text default '0', directincome text default '0',
  type text default '') returns table (strresult text) language plpgsql as $$
declare
  v_min numeric := coalesce(nullif($5, '')::numeric, 0); v_max numeric := coalesce(nullif($6, '')::numeric, 0); v_mrp numeric := coalesce(nullif($11, '')::numeric, 0);
  v_tax numeric := coalesce(nullif($13, '')::numeric, 0); v_direct numeric := coalesce(nullif($18, '')::numeric, 0);
  v_kid integer := coalesce(cmz_int($2), 0); v_net numeric;
begin
  if cmz_int($17) = 2 then v_mrp := v_min; else v_min := v_mrp; v_max := v_mrp; end if;
  v_net := v_mrp + v_mrp * v_tax / 100;
  if upper($1) = 'ADD' then
    insert into tbl_subscriptionmaster (subscriptionheading, subscriptiondetails, price, netpayable, payble_amt, mininvestment, maxinvestment, isactive, status, packagecolor, amountcolor, mrp,
      iscompound, service_tax_per, istrailsubscription, productcode, purchasepricetype, noofdaysforidactivation)
    values ($4, $7, v_max, v_net, v_max, v_min, v_max, cmz_int($8), 1, $9, $10, v_mrp, coalesce(cmz_int($14), 0), v_tax, cmz_int($15), $16, cmz_int($17), 0)
    returning tsmid into v_kid;
    insert into kit_master (kid, pcode, title, amount, bv, status, mininvestment, maxinvestment, image, type) overriding system value
    values (v_kid, $16, $4, v_max, v_max, cmz_int($8), v_min, v_max, coalesce($12, ''), $19);
    insert into tbl_roimaster (tsmid) values (v_kid);
    if not exists (select 1 from tbl_direct_income_slab d where d.kid = v_kid) then
      insert into tbl_direct_income_slab (investmentfromslot, investmenttoslot, referralincomepercentage, active, noofdirectactivemember, kid) values (100, 999999999, v_direct, 1, 0, v_kid);
    end if;
  elsif upper($1) = 'UPDATE' then
    update kit_master k set pcode = $16, title = $4, amount = v_max, bv = v_max, status = cmz_int($8), mininvestment = v_min, maxinvestment = v_max,
      image = case when coalesce($12, '') = '' then k.image else $12 end, type = $19 where k.kid = v_kid;
    update tbl_subscriptionmaster s set isactive = cmz_int($8), subscriptionheading = $4, subscriptiondetails = $7, price = v_max, netpayable = v_net, payble_amt = v_max, mininvestment = v_min,
      maxinvestment = v_max, packagecolor = $9, amountcolor = $10, mrp = v_mrp, iscompound = coalesce(cmz_int($14), 0), service_tax_per = v_tax, istrailsubscription = cmz_int($15),
      productcode = $16, purchasepricetype = cmz_int($17) where s.tsmid = v_kid;
    update tbl_direct_income_slab d set referralincomepercentage = v_direct where d.kid = v_kid;
  end if;
  return query select 'SUCCESS'::text;
end $$;

-- --------------------------------------------------------------------------------------------------- news, KYC, password
create type cmz_adm_news_row as (rownumber bigint, nid integer, title text, descriptions text, date text, type text, totalcount bigint);
-- PORT-NOTE: @TYPE is ignored by the original. Kept.
create function usp_get_news(startrowindex text default '1', maxrows text default '10', searchfield text default '', searchvalue text default '', fromdate text default '', todate text default '',
  type text default '') returns setof cmz_adm_news_row language sql stable as $$
  with f as (select n, row_number() over (order by n.date desc, n.nid desc) rn, count(*) over () cnt from tbl_news n
    where coalesce(n.status, 1) = 1 and (coalesce($3, '') <> 'TITLE' or coalesce($4, '') = '' or n.title = $4) and cmz_adm_range(n.date::date, $5, $6))
  select f.rn, (f.n).nid, (f.n).title::text, (f.n).descriptions, to_char((f.n).date, 'DD Mon YYYY'), (f.n).type::text, f.cnt from f where cmz_adm_page($1, $2, f.rn) order by f.rn
$$;

create type cmz_adm_kyc_row as (rownumber bigint, regno bigint, username text, loginid text, mobile text, emailid text, photoimage text, photostatus text, idfruntimgno text, fruntimg text,
  backimg text, idfruntimgstatus text, pcidno text, pancardimg text, panstatus text, bankimg text, accountno text, accountholdername text, ifsccode text, bankname text, branchname text,
  bankstatus text, allstatus text, isprofilestatus text, createdate timestamp, allapproveddate timestamp, kycmode integer, kycattempt bigint, totalcount bigint);
create function usp_memberkyc_details_report(startrowindex text default '1', maxrows text default '100', searchfield text default '', searchvalue text default '', fromdate text default '',
  todate text default '', serachallstatus text default '10', kycattemp text default '0') returns setof cmz_adm_kyc_row language sql stable as $$
  with f as (
    select k, m, (select count(*) from tbl_member_kyc_history h where h.regno = m.regno) att, row_number() over (order by k.createdate desc nulls last, k.mkdid desc) rn, count(*) over () cnt
    from tbl_member_kyc_details k join member_master m on m.regno = k.regno
    where (coalesce($3, '') = '' or coalesce($4, '') = '' or case lower($3) when 'username' then lower(m.username) = lower($4) when 'membername' then m.fname ilike '%' || $4 || '%'
        when 'mobileno' then m.mobile = $4 when 'emailid' then lower(m.emailid) = lower($4) when 'cityname' then lower(m.cityname) = lower($4) when 'statename' then lower(m.statename) = lower($4)
        when 'accountnumber' then k.accountno = $4 else true end)
      and (coalesce(cmz_int($7), 10) = 10 or k.allstatus = cmz_int($7)) and cmz_adm_range(k.createdate::date, $5, $6, false)
      and (coalesce(cmz_int($8), 0) not in (1, 2) or exists (select 1 from tbl_member_kyc_history h where h.regno = k.regno) = (cmz_int($8) = 1))
  )
  select f.rn, (f.m).regno, (f.m).username::text, (f.m).loginid::text, (f.m).mobile::text, (f.m).emailid::text, (f.k).photoimage::text, w.s[coalesce((f.k).photostatus, -9) + 1],
    coalesce((f.k).idfruntimgno, '')::text, coalesce((f.k).fruntimg, '')::text, coalesce((f.k).backimg, '')::text, w.s[coalesce((f.k).idfruntimgstatus, -9) + 1], (f.k).pcidno::text,
    (f.k).pancardimg::text, w.s[coalesce((f.k).panstatus, -9) + 1], (f.k).bankimg::text, (f.k).accountno::text, (f.k).accountholdername::text, (f.k).ifsccode::text, (f.k).bankname::text,
    (f.k).branchname::text, w.s[coalesce((f.k).bankstatus, -9) + 1], w.s[coalesce((f.k).allstatus, -9) + 1], w.s[coalesce((f.k).isprofilestatus, -9) + 1], (f.k).createdate,
    coalesce((f.k).allapproveddate, '1900-01-01'), (f.m).kycmode::integer, f.att, f.cnt
  from f cross join (select array['PENDING', 'INPROCESS', 'APPROVED', 'REJECTED'] s) w where cmz_adm_page($1, $2, f.rn) order by f.rn
$$;

create function usp_changepasswordhistory(plid text default '0', username text default '', oldpassword text default '', newpassword text default '', confirmpassword text default '',
  ipaddress text default '', latitude text default '', longitude text default '', type text default '', status text default '') returns void language sql as $$
  insert into tbl_changepasswordhistory (plid, username, oldpassword, newpassword, confirmpassword, ipaddress, latitude, longitude, type, status)
  values (cmz_int($1), $2, $3, $4, $5, $6, $7, $8, $9, $10)
$$;

commit;
