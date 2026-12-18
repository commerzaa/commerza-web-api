-- Member KYC: the FSSAI licence is optional. PAN + bank are enough to send the KYC to Admin.
-- Same function as installed before (photos optional), only the completeness rule changed:
--   before: FSSAI number + PAN + account no + IFSC      now: PAN + account no + IFSC (FSSAI sent too when added)
-- Status codes on tbl_member_kyc_details: 0 not submitted, 4 saved, 2 sent to Admin (INPROCESS), 1 approved, 3 rejected.
-- Safe to re-run. Apply:  node scripts/apply-sql.js database/kyc_fssai_optional.sql

BEGIN;
CREATE OR REPLACE FUNCTION dbo.usp_member_kyc_details(regno bigint DEFAULT 0, photoimage text DEFAULT ''::text, fruntimg text DEFAULT ''::text, backimg text DEFAULT ''::text, pancardimg text DEFAULT ''::text, bankimg text DEFAULT ''::text, idno text DEFAULT ''::text, idtype integer DEFAULT 0, pcidtype integer DEFAULT 0, pcidno text DEFAULT ''::text, dob text DEFAULT '1900-01-01'::text, accountno text DEFAULT ''::text, accountholdername text DEFAULT ''::text, ifsccode text DEFAULT ''::text, branchname text DEFAULT ''::text, bankname text DEFAULT ''::text, kyctype text DEFAULT 'OFFLINE'::text)
 RETURNS TABLE(result text)
 LANGUAGE plpgsql
AS $function$
DECLARE
  v_regno integer := usp_member_kyc_details.regno::integer;
  v_mkdid integer;
  v_dob date := NULL;
  v_row dbo.tbl_member_kyc_details%ROWTYPE;
  v_all_complete boolean := false;
BEGIN
  IF COALESCE(NULLIF(TRIM(usp_member_kyc_details.dob), ''), '1900-01-01') <> '1900-01-01' THEN
    BEGIN
      v_dob := TRIM(usp_member_kyc_details.dob)::date;
    EXCEPTION WHEN OTHERS THEN
      v_dob := NULL;
    END;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM dbo.tbl_member_kyc_details k WHERE k.regno = v_regno) THEN
    SELECT COALESCE(MAX(mkdid), 0) + 1 INTO v_mkdid FROM dbo.tbl_member_kyc_details;
    INSERT INTO dbo.tbl_member_kyc_details (
      mkdid, regno, photostatus, idfruntimgstatus, panstatus, bankstatus, allstatus, createdate, updateddate
    ) VALUES (
      v_mkdid, v_regno, 0, 0, 0, 0, 0, NOW(), NOW()
    );
  END IF;

  -- Save individual document as 4 (SAVED locally; not sent to Admin until all 4 are complete)
  IF TRIM(COALESCE(usp_member_kyc_details.photoimage, '')) <> '' THEN
    UPDATE dbo.tbl_member_kyc_details k
    SET photoimage = TRIM(usp_member_kyc_details.photoimage),
        photostatus = CASE WHEN COALESCE(k.photostatus, 0) = 1 THEN 1 ELSE 4 END,
        photocreatedate = NOW(),
        updateddate = NOW()
    WHERE k.regno = v_regno;
  END IF;

  IF TRIM(COALESCE(usp_member_kyc_details.idno, '')) <> '' OR TRIM(COALESCE(usp_member_kyc_details.fruntimg, '')) <> '' THEN
    UPDATE dbo.tbl_member_kyc_details k
    SET idfruntimgtype = CASE WHEN COALESCE(usp_member_kyc_details.idtype, 0) > 0 THEN usp_member_kyc_details.idtype ELSE k.idfruntimgtype END,
        idfruntimgno = CASE WHEN TRIM(COALESCE(usp_member_kyc_details.idno, '')) <> '' THEN TRIM(usp_member_kyc_details.idno) ELSE k.idfruntimgno END,
        fruntimg = CASE WHEN TRIM(COALESCE(usp_member_kyc_details.fruntimg, '')) <> '' THEN TRIM(usp_member_kyc_details.fruntimg) ELSE k.fruntimg END,
        backimg = CASE WHEN TRIM(COALESCE(usp_member_kyc_details.backimg, '')) <> '' THEN TRIM(usp_member_kyc_details.backimg) ELSE k.backimg END,
        idfruntimgstatus = CASE WHEN COALESCE(k.idfruntimgstatus, 0) = 1 THEN 1 ELSE 4 END,
        idfruntimgcreateddate = NOW(),
        updateddate = NOW()
    WHERE k.regno = v_regno;

    UPDATE dbo.member_master m
    SET kycidnumber = CASE WHEN TRIM(COALESCE(usp_member_kyc_details.idno, '')) <> '' THEN TRIM(usp_member_kyc_details.idno) ELSE m.kycidnumber END
    WHERE m.regno = v_regno;
  END IF;

  IF TRIM(COALESCE(usp_member_kyc_details.pcidno, '')) <> '' OR TRIM(COALESCE(usp_member_kyc_details.pancardimg, '')) <> '' THEN
    UPDATE dbo.tbl_member_kyc_details k
    SET pcidtype = CASE WHEN COALESCE(usp_member_kyc_details.pcidtype, 0) > 0 THEN usp_member_kyc_details.pcidtype ELSE COALESCE(k.pcidtype, 1) END,
        pcidno = CASE WHEN TRIM(COALESCE(usp_member_kyc_details.pcidno, '')) <> '' THEN UPPER(TRIM(usp_member_kyc_details.pcidno)) ELSE k.pcidno END,
        pancardimg = CASE WHEN TRIM(COALESCE(usp_member_kyc_details.pancardimg, '')) <> '' THEN TRIM(usp_member_kyc_details.pancardimg) ELSE k.pancardimg END,
        dob = COALESCE(v_dob, k.dob),
        panstatus = CASE WHEN COALESCE(k.panstatus, 0) = 1 THEN 1 ELSE 4 END,
        pancreateddate = NOW(),
        updateddate = NOW()
    WHERE k.regno = v_regno;

    UPDATE dbo.member_master m
    SET panno = CASE WHEN TRIM(COALESCE(usp_member_kyc_details.pcidno, '')) <> '' THEN UPPER(TRIM(usp_member_kyc_details.pcidno)) ELSE m.panno END
    WHERE m.regno = v_regno;
  END IF;

  IF TRIM(COALESCE(usp_member_kyc_details.accountno, '')) <> '' OR TRIM(COALESCE(usp_member_kyc_details.bankimg, '')) <> '' THEN
    UPDATE dbo.tbl_member_kyc_details k
    SET accountholdername = CASE WHEN TRIM(COALESCE(usp_member_kyc_details.accountholdername, '')) <> '' THEN TRIM(usp_member_kyc_details.accountholdername) ELSE k.accountholdername END,
        accountno = CASE WHEN TRIM(COALESCE(usp_member_kyc_details.accountno, '')) <> '' THEN TRIM(usp_member_kyc_details.accountno) ELSE k.accountno END,
        ifsccode = CASE WHEN TRIM(COALESCE(usp_member_kyc_details.ifsccode, '')) <> '' THEN UPPER(TRIM(usp_member_kyc_details.ifsccode)) ELSE k.ifsccode END,
        bankname = CASE WHEN TRIM(COALESCE(usp_member_kyc_details.bankname, '')) <> '' THEN TRIM(usp_member_kyc_details.bankname) ELSE k.bankname END,
        branchname = CASE WHEN TRIM(COALESCE(usp_member_kyc_details.branchname, '')) <> '' THEN TRIM(usp_member_kyc_details.branchname) ELSE k.branchname END,
        bankimg = CASE WHEN TRIM(COALESCE(usp_member_kyc_details.bankimg, '')) <> '' THEN TRIM(usp_member_kyc_details.bankimg) ELSE k.bankimg END,
        bankstatus = CASE WHEN COALESCE(k.bankstatus, 0) = 1 THEN 1 ELSE 4 END,
        bankcreateddate = NOW(),
        updateddate = NOW()
    WHERE k.regno = v_regno;
  END IF;

  -- Member KYC is PAN and bank (required) plus an optional FSSAI licence (kept in the ID-proof columns); no photo.
  -- Once PAN and bank are saved the KYC goes to Admin (status = 2 / INPROCESS), with the FSSAI licence if one was added.
  SELECT * INTO v_row FROM dbo.tbl_member_kyc_details k WHERE k.regno = v_regno LIMIT 1;
  v_all_complete :=
    -- photos are optional; FSSAI is optional: PAN and bank details decide completeness
    TRIM(COALESCE(v_row.pcidno, '')) <> ''
    AND TRIM(COALESCE(v_row.accountno, '')) <> ''
    AND TRIM(COALESCE(v_row.ifsccode, '')) <> '';

  IF v_all_complete THEN
    UPDATE dbo.tbl_member_kyc_details
    SET idfruntimgstatus = CASE WHEN COALESCE(idfruntimgstatus, 0) = 1 THEN 1
                                WHEN TRIM(COALESCE(idfruntimgno, '')) <> '' THEN 2
                                ELSE COALESCE(idfruntimgstatus, 0) END,
        panstatus = CASE WHEN COALESCE(panstatus, 0) = 1 THEN 1 ELSE 2 END,
        bankstatus = CASE WHEN COALESCE(bankstatus, 0) = 1 THEN 1 ELSE 2 END,
        allstatus = CASE WHEN COALESCE(allstatus, 0) = 1 THEN 1 ELSE 2 END,
        updateddate = NOW()
    WHERE dbo.tbl_member_kyc_details.regno = v_regno;
  ELSE
    UPDATE dbo.tbl_member_kyc_details
    SET allstatus = CASE WHEN COALESCE(allstatus, 0) = 1 THEN 1 ELSE 0 END,
        updateddate = NOW()
    WHERE dbo.tbl_member_kyc_details.regno = v_regno;
  END IF;

  RETURN QUERY SELECT 'success'::text;
END;
$function$;

COMMIT;
