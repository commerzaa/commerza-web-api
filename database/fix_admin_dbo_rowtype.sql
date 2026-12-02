-- compat_affiliate_dbo_views.sql adds dbo.member_master (a view over public.member_master) and the
-- API connects with search_path=dbo,public, so "from member_master m" now yields dbo.member_master rows.
-- The admin helpers below only took public.member_master, which broke every admin search
-- ("function cmz_adm_search(member_master, text, text) does not exist"). These overloads take the view's row type.
-- Apply: node scripts/apply-sql.js database/fix_admin_dbo_rowtype.sql

create or replace function public.cmz_adm_name(m dbo.member_master) returns text language sql immutable as $$
  select coalesce(m.fname, '') || ' ' || coalesce(m.mname, '') || ' ' || coalesce(m.lname, '')
$$;

create or replace function public.cmz_adm_search(m dbo.member_master, p_field text, p_value text) returns boolean language sql stable as $$
  select case when coalesce(p_field, '') = '' or coalesce(p_value, '') = '' then true else
    case lower(p_field)
      when 'username' then m.username when 'loginid' then m.loginid when 'membername' then public.cmz_adm_name(m)
      when 'mobileno' then m.mobile when 'mobile' then m.mobile when 'emailid' then m.emailid when 'cityname' then m.cityname
      when 'statename' then m.statename when 'panno' then m.panno when 'address' then m.address else p_value end
    ilike '%' || p_value || '%' end
$$;
