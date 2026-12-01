-- db_shopping: replacement for the bulk-converted dbo.usp_user_order_list.
-- The converted version (dbshopping_procedures_postgresql.sql) is declared RETURNS SETOF record, so no caller can run it
-- ("a column definition list is required"). This version returns a named row type. Callers: src/modules/order.js (member
-- My Orders), portal/user-panel-orders.js, portal/order-direct-login.js, merchant/orders.js, franchise/orders.js.
-- Source: d:\old commerza\db\dbshopping.sql, dbo.USP_USER_ORDER_LIST.
--   * one row per ordered product (TBL_PRODUCT_ORDER_MASTER line) of the customer's orders (OM.LOGINID = @LOGINID)
--   * @SEARCHFIELD = an order id; @STATUS 'OPEN' / 'Refund' / 'CANCELLED' / 'COMPLETED' / '' (all); @DID > 1 limits to that DID
--   * paging (page-1)*maxrows+1 .. page*maxrows over the filtered rows (T-SQL paged before the status filter)
-- An empty @LOGINID returns nothing (T-SQL built "OM.LOGINID=''" and matched no order).
--
-- Safe to re-run. Apply:  node scripts/apply-sql.js database/shopping_order_procs.sql shopping

begin;

drop function if exists dbo.usp_user_order_list(integer, integer, character varying, character varying, character varying, character varying,
  character varying, integer, character varying, integer);
drop function if exists dbo.usp_user_order_list(text, text, text, text, text, text, text, text, text);
drop type if exists dbo.cmz_user_order_row;
create type dbo.cmz_user_order_row as (
  rownumber bigint, orid bigint, poid bigint, replacementday integer, replacementdate date, checksla integer, orderid varchar,
  totalpaybleamt numeric, paymode varchar, payremark varchar, orderdate text, name text, mobileno varchar, shippingaddress text,
  product_name varchar, quntity integer, singleprodprice numeric, netpaybleprice numeric, total_ship_ch numeric, total_cost numeric,
  total_payble_vat numeric, total_purchase_cost numeric, orderqty integer, ordertotalamount numeric, ordertotalvat numeric,
  ordershippingcharges numeric, prod_images text, status varchar, ostatus varchar, brcode bigint, brname varchar, order_pv numeric,
  order_bv numeric, intstatus integer, customerwallet numeric, mlmwallet numeric, mlmwallet1 numeric, mlmwallet2 numeric, mlmwallet3 numeric,
  onlinepayments numeric, mlmwallettransactionid text, mlmwallet1transactionid text, mlmwallet2transactionid text,
  mlmwallet3transactionid text, onlinepaymentstransactionid text, canceldate text, emailid varchar, invoiceno varchar, sprid bigint,
  refundfileimage varchar, totalcount bigint);

create or replace function dbo.usp_user_order_list(
  startrowindex text default '1', maxrows text default '50', searchfield text default '', searchvalue text default '', fromdate text default '',
  todate text default '', loginid text default '', status text default '', did text default '0')
returns setof dbo.cmz_user_order_row language plpgsql stable as $$
#variable_conflict use_column
declare
  v_page   integer := greatest(coalesce(nullif(btrim(usp_user_order_list.startrowindex), '')::int, 1), 1);
  v_size   integer := greatest(coalesce(nullif(btrim(usp_user_order_list.maxrows), '')::int, 50), 1);
  v_login  text := btrim(coalesce(usp_user_order_list.loginid, ''));
  v_order  text := btrim(coalesce(usp_user_order_list.searchfield, ''));
  v_status text := upper(btrim(coalesce(usp_user_order_list.status, '')));
  v_did    integer := coalesce(nullif(btrim(usp_user_order_list.did), '')::int, 0);
begin
  if v_login = '' then return; end if;
  return query
  with rows as (
    select om.orid, pom.poid, coalesce(imsp.procurementsla, 0) as sla, om.orderdate, om.orderid, om.order_netamt, om.paymode, om.payremark,
           om.fname, om.lname, om.mobileno, om.address, om.sh_city, om.pincode, pom.product_name, pom.product_qty, pom.single_dap, pom.total_dap,
           pom.total_ship_ch as p_ship, pom.total_cost, pom.total_payble_vat, pom.total_purchase_cost, om.order_qty, om.order_dap, om.total_vat,
           om.total_ship_ch as o_ship, pom.prod_images, pom.status as p_status, om.status as o_status, om.branchid, brm.fname as br_name,
           imsp.pv, imsp.bv, pom.intstatus, oph.cashbackwalletused, oph.cashwalletused, oph.voucherwalletused, oph.cashbackwallettransactionid,
           oph.cashwallettransactionid, oph.voucherwallettransactionid, onl.amount as online_amount, onl.orderid as online_orderid,
           ocs.cancel, brm.emailid as br_email, pom.invoiceno, imsp.sprid, ocs.refundfileimage
    from dbo.tbl_order_master om
    left join dbo.tbl_product_order_master pom on om.orderid = pom.orderid
    left join dbo.ims_subproduct imsp on imsp.sprid::text = pom.subprcode
    left join dbo.tbl_customerlogin brm on brm.loginid = om.loginid
    left join dbo.tbl_orderpayment_history oph on oph.orderid = om.orderid
    left join dbo.tbl_orderonlinerequests orq on orq.orderid = om.orderid
    left join dbo.tbl_onlinepaymenthistory onl on onl.refernecid = orq.transactionid
    left join dbo.tbl_order_confirmedstaus ocs on pom.orderno = ocs.orderno
    where pom.intstatus >= 0 and om.loginid = v_login
      and (v_order = '' or om.orderid = v_order)
      and (v_did <= 1 or brm.did = v_did)
      and (v_status = '' or (v_status = 'OPEN' and pom.intstatus in (0, 1)) or (v_status = 'REFUND' and upper(pom.status) = 'REFUND')
           or (v_status = 'CANCELLED' and pom.intstatus = 7) or (v_status = 'COMPLETED' and pom.intstatus = 6)
           or v_status not in ('OPEN', 'REFUND', 'CANCELLED', 'COMPLETED'))
  ),
  numbered as (select r.*, row_number() over (order by r.orderdate desc, r.poid) as rn, count(*) over () as cnt from rows r)
  select n.rn, n.orid, n.poid, n.sla, (n.orderdate + make_interval(days => n.sla))::date,
         (case when n.orderdate + make_interval(days => n.sla) >= now() then 1 else 0 end), n.orderid::varchar, n.order_netamt, n.paymode::varchar,
         n.payremark::varchar, to_char(n.orderdate, 'DD-Mon-YYYY HH12:MI AM'), (coalesce(n.fname, '') || ' ' || coalesce(n.lname, ''))::text,
         n.mobileno::varchar, (coalesce(n.address, '') || ' ' || coalesce(n.sh_city, '') || ' (' || coalesce(n.pincode, '') || ') India')::text,
         n.product_name::varchar, n.product_qty, n.single_dap, n.total_dap, n.p_ship, n.total_cost, n.total_payble_vat, n.total_purchase_cost,
         n.order_qty, n.order_dap, n.total_vat, n.o_ship, coalesce(n.prod_images, 'default-product-image.png')::text, n.p_status::varchar,
         n.o_status::varchar, n.branchid, n.br_name::varchar, coalesce(n.pv, 0), coalesce(n.bv, 0), n.intstatus, 0::numeric,
         coalesce(n.cashbackwalletused, 0), coalesce(n.cashwalletused, 0), coalesce(n.voucherwalletused, 0), 0::numeric,
         coalesce(case when btrim(coalesce(n.online_amount, '')) ~ '^\d+(\.\d+)?$' then btrim(n.online_amount)::numeric end, 0),
         coalesce(n.cashbackwallettransactionid, '0'), coalesce(n.cashwallettransactionid, '0'), coalesce(n.voucherwallettransactionid, '0'),
         ''::text, coalesce(n.online_orderid, ''), to_char(n.cancel, 'DD-Mon-YYYY HH12:MI AM'), n.br_email::varchar, n.invoiceno::varchar,
         coalesce(n.sprid, 0), coalesce(n.refundfileimage, '')::varchar, n.cnt
  from numbered n
  where n.rn between (v_page - 1) * v_size + 1 and v_page * v_size
  order by n.rn;
end $$;

commit;
