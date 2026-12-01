-- DEMO rows for the member portal "My Share" page (local development only, do NOT run in production).
-- Share owner: customer clid 8 (member 59543310). Bonus amounts are 0 and redeem_flag is true, so nothing is payable.
-- Safe to re-run.  Apply:  node scripts/apply-sql.js database/seed_member_share_demo.sql shopping
-- Remove:  delete from dbo.affiliate_share_link_info where order_id like 'DEMO-SHARE-%';
begin;
insert into dbo.affiliate_share_link_info (share_by_id, share_to_id, share_to_name, link, bonus_type, bonus_value, sprid, created_on, last_updated_on,
  ready_for_redeem_on, complete_flag, remark, redeem_flag, admin_receive_amt, user_receive_amt, order_id, qty)
select 8, cl.clid, cl.fname, '', 'F', 0, p.sprid, d.created_on, d.updated_on, d.redeem_on, d.flag, d.remark, true, 0, 0, d.order_id, 1
from (values
  ('DEMO-SHARE-1', 1, 13, timestamp '2026-11-29 10:10:08', timestamp '2026-11-29 10:10:16', null::timestamp, 1, 'Clicked Proceed To Payment'),
  ('DEMO-SHARE-2', 2, 8, timestamp '2026-11-28 13:02:00', timestamp '2026-11-28 13:02:00', timestamp '2026-12-08 13:02:12', 3, 'COMPLETED')
) as d(order_id, pos, to_clid, created_on, updated_on, redeem_on, flag, remark)
join (select sp.sprid, row_number() over (order by sp.sprid) as pos
      from dbo.ims_subproduct sp join dbo.ims_masterproduct mp on mp.mprid = sp.mprid where coalesce(mp.producttitle, '') <> '') p on p.pos = d.pos
join dbo.tbl_customerlogin cl on cl.clid = d.to_clid
where exists (select 1 from dbo.tbl_customerlogin o where o.clid = 8)
  and not exists (select 1 from dbo.affiliate_share_link_info x where x.order_id = d.order_id);
commit;
