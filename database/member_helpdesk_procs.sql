-- Member "Help Desk" pages: PostgreSQL versions of the db_affiliate procedures they call.
-- Caller: src/modules/help-desk.js (TicketList, CreateTicket).
--   usp_allticket     <- dbo.USP_ALLTICKET     (ticket list; also used by the admin panel's ticket list)
--   sp_createaticket  <- dbo.SP_CREATEATICKET  (new ticket)
--
-- Notes:
--   * Visible tickets are ACTIVE = 0 (T-SQL rule; SP_CREATEATICKET creates tickets with ACTIVE = 0, STATUS = 1).
--     The demo tickets from seed_member_demo.sql have ACTIVE = 1 and are therefore not listed.
--   * STATUS is a TBL_STATUSMASTER id. Its names are not known here and the table is empty locally, so the list shows the
--     TBL_STATUSMASTER name when there is one, otherwise the stored value, with 1 shown as 'Open'. The status filter accepts
--     an id or a name ('Open', 'Closed', ...).
--   * paging is (page-1)*maxrows+1 .. page*maxrows; dates accept YYYY-MM-DD and DD-MM-YYYY; the ticket number is random
--     (7 digits, as T-SQL) and retried if already used.
--
-- Safe to re-run. Apply:  node scripts/apply-sql.js database/member_helpdesk_procs.sql

begin;

-- templates read after a ticket is created (help-desk.js); present but not sent
insert into tbl_emailaction (eid, action_name, email_content, action_status, email_or_sms, api_status, email_send_to, email_send_status, isemailactive, email_subject)
select 15, 'Ticket Created', 'Your support ticket has been created.', 'Active', 1, 0, 0, 0, false, 'Support ticket created'
where not exists (select 1 from tbl_emailaction t where t.eid = 15);
insert into tbl_smsaction (id, moduleid, action_name, sms_content, action_status, sms_send_status, smscategory)
select 18, 0, 'Ticket Created', 'Your support ticket has been created.', 'Active', 0, 'Ticket'
where not exists (select 1 from tbl_smsaction t where t.id = 18);

-- ===== Ticket list ======================================================================================================
drop function if exists usp_allticket(text, text, text, text, text, text, text, text, text);
drop type if exists cmz_ticket_row;
create type cmz_ticket_row as (
  rownumber bigint, message text, ticketno varchar, categoryname varchar, lastupdate text, date text, subject text, status text, name varchar,
  phone varchar, fulllastupdate text, fulldate text, username varchar, fromplid bigint, tmid integer, isreadadmin integer, isreadmem integer,
  recordcount bigint);

create or replace function usp_allticket(
  fromdate text default '', todate text default '', status text default '0', searchfield text default '', searchvalue text default '',
  startrowindex text default '1', maxrows text default '100', fromplid text default '', orderbydate text default '')
returns setof cmz_ticket_row language plpgsql stable as $$
#variable_conflict use_column
declare
  v_page   integer := greatest(coalesce(cmz_int(usp_allticket.startrowindex), 1), 1);
  v_size   integer := greatest(coalesce(cmz_int(usp_allticket.maxrows), 100), 1);
  v_from   date := cmz_report_date(usp_allticket.fromdate);
  v_to     date := cmz_report_date(usp_allticket.todate);
  v_status text := btrim(coalesce(usp_allticket.status, '0'));
  v_sf     text := btrim(coalesce(usp_allticket.searchfield, ''));
  v_sv     text := btrim(coalesce(usp_allticket.searchvalue, ''));
  v_plid   text := btrim(coalesce(usp_allticket.fromplid, ''));
  v_asc    boolean := lower(coalesce(usp_allticket.orderbydate, '')) = 'asc';
begin
  return query
  with rows as (
    select tm.*, pl.fname as pl_name, pl.mobile as pl_mobile, pl.username as pl_user,
           coalesce(ts.name, case when tm.status = '1' then 'Open' else tm.status end) as status_name
    from tbl_ticketmaster tm
    join member_master pl on pl.regno = tm.fromplid
    left join tbl_statusmaster ts on ts.id::text = tm.status
    where tm.active = 0 and coalesce(tm.isdelete, 0) = 0
      and (v_from is null or tm.date::date >= v_from) and (v_to is null or tm.date::date <= v_to)
      and (v_status in ('', '0') or tm.status = v_status
           or lower(coalesce(ts.name, case when tm.status = '1' then 'Open' else tm.status end)) = lower(v_status))
      and (v_sv = '' or (v_sf = '1' and tm.ticketno = v_sv) or (v_sf = '2' and pl.fname ilike '%' || v_sv || '%')
           or (v_sf = '3' and pl.username ilike '%' || v_sv || '%') or (v_sf = '4' and tm.categoryname ilike '%' || v_sv || '%')
           or (v_sf = '5' and pl.mobile ilike '%' || v_sv || '%') or v_sf not in ('1', '2', '3', '4', '5'))
      and (v_plid = '' or tm.fromplid::text = v_plid)
  ),
  numbered as (
    select r.*, row_number() over (order by case when v_asc then r.date end asc, case when not v_asc then r.date end desc, r.tmid desc) as rn,
           count(*) over () as cnt
    from rows r
  )
  select n.rn, n.message, n.ticketno::varchar, n.categoryname::varchar, to_char(n.lastupdate, 'DD Mon YYYY'), to_char(n.date, 'DD Mon YYYY'),
         n.subject, n.status_name::text, coalesce(n.pl_name, '')::varchar, coalesce(n.pl_mobile, '')::varchar,
         to_char(n.lastupdate, 'Mon DD YYYY HH12:MIAM'), to_char(n.date, 'Mon DD YYYY HH12:MIAM'), n.pl_user::varchar, n.fromplid, n.tmid,
         coalesce(n.isreadadmin, 0)::integer, coalesce(n.isreadmem, 0)::integer, n.cnt
  from numbered n
  where n.rn between (v_page - 1) * v_size + 1 and v_page * v_size
  order by n.rn;
end $$;

-- ===== New ticket =======================================================================================================
drop function if exists sp_createaticket(text, text, text, text, text, text);
create or replace function sp_createaticket(
  fromplid text default '', categoryname text default '', catid text default '0', subject text default '', message text default '',
  image text default '')
returns table (intresult1 varchar, memberemailid varchar, ticketid varchar, intresult integer) language plpgsql as $$
#variable_conflict use_column
declare
  v_no  text;
  v_try integer := 0;
begin
  if coalesce(cmz_int(sp_createaticket.fromplid), 0) <= 0
     or not exists (select 1 from member_master m where m.regno = cmz_int(sp_createaticket.fromplid)) then
    return query select 'Cancel'::varchar, ''::varchar, ''::varchar, 0; return;
  end if;
  loop
    v_no := (1111111 + floor(random() * (9999999 - 1111111)))::bigint::text;
    v_try := v_try + 1;
    exit when not exists (select 1 from tbl_ticketmaster t where t.ticketno = v_no) or v_try > 20;
  end loop;

  insert into tbl_ticketmaster (ticketno, fromplid, torequestno, categoryname, subject, message, date, lastupdate, status, active, fromtype1, toid,
                                tmimage, isreadadmin, isreadmem, isattend, catid, uid, lastreplyfrom, notifytype, dontautoclose, isdelete)
  values (v_no, cmz_int(sp_createaticket.fromplid), '', sp_createaticket.categoryname, sp_createaticket.subject, sp_createaticket.message, now(), now(),
          '1', 0, 0, '', sp_createaticket.image, 0, 0, 0, coalesce(cmz_int(sp_createaticket.catid), 0), 0, 0, 0, 0, 0);

  return query select 'Ok'::varchar, ''::varchar, v_no::varchar, 1;
exception when others then
  raise warning 'sp_createaticket: %', sqlerrm;
  return query select 'Cancel'::varchar, ''::varchar, ''::varchar, 0;
end $$;

commit;
