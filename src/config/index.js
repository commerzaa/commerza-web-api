'use strict';
require('dotenv').config();
const path = require('path');
const fs = require('fs');
const tls = require('tls');
const env = process.env;
const bool = (v, d = false) => (v === undefined ? d : String(v).toLowerCase() === 'true');

/** JWT_SECRET signs every login token, so there is no fallback: refuse to start with a missing or weak one. */
function requireJwtSecret() {
  const s = env.JWT_SECRET || '';
  if (s.length < 32 || s === 'change-me-to-a-long-random-string') {
    throw new Error('JWT_SECRET must be set to a random value of at least 32 characters. Generate one with: '
      + "node -e \"console.log(require('crypto').randomBytes(48).toString('hex'))\"");
  }
  return s;
}

/**
 * Central config. Every legacy Web.config <appSettings> key is exposed under `app`
 * with the SAME key name, so ported code can do `config.app.CompanyName` etc.
 */
module.exports = {
  env: env.NODE_ENV || 'development',
  port: parseInt(env.PORT, 10) || 3001,
  backgroundJobs: bool(env.BACKGROUND_JOBS_ENABLED, true),
  jwt: {
    secret: requireJwtSecret(),
    expiresIn: env.JWT_EXPIRES_IN || '7d',
    // shopping-site customers get a short-lived access token plus a refresh token (POST /api/CustomerRefreshToken)
    customerExpiresIn: env.JWT_CUSTOMER_EXPIRES_IN || '15m',
    // partner & admin portals also use short-lived access tokens + refresh token rotation
    portalExpiresIn: env.JWT_PORTAL_EXPIRES_IN || env.JWT_CUSTOMER_EXPIRES_IN || '15m',
    refreshExpiresDays: parseInt(env.JWT_REFRESH_EXPIRES_DAYS, 10) || 30,
  },
  pg: {
    max: parseInt(env.PG_POOL_MAX, 10) || 20,
    ssl: bool(env.PG_SSL) ? {
      rejectUnauthorized: true,
      ...(env.PG_SSL_CA_PATH
        ? { ca: fs.readFileSync(env.PG_SSL_CA_PATH, 'utf8') }
        : {}),
      // Through an SSH tunnel the host is 127.0.0.1, but the certificate names the real server:
      // PG_SSL_SERVERNAME is the name the certificate is checked against (it is still verified).
      ...(env.PG_SSL_SERVERNAME
        ? { checkServerIdentity: (_host, cert) => tls.checkServerIdentity(env.PG_SSL_SERVERNAME, cert) }
        : {})
    } : false,
    affiliate: {
      host: env.PG_AFFILIATE_HOST, port: parseInt(env.PG_AFFILIATE_PORT, 10) || 5432,
      database: env.PG_AFFILIATE_DB, user: env.PG_AFFILIATE_USER, password: env.PG_AFFILIATE_PASSWORD,
    },
    shopping: {
      host: env.PG_SHOPPING_HOST, port: parseInt(env.PG_SHOPPING_PORT, 10) || 5432,
      database: env.PG_SHOPPING_DB, user: env.PG_SHOPPING_USER, password: env.PG_SHOPPING_PASSWORD,
    },
  },
  encryptionKey: env.ENCRYPTION_KEY || 'change-me-in-env',
  adminEncryptionKey: env.ADMIN_ENCRYPTION_KEY || env.ENCRYPTION_KEY || 'change-me-in-env',
  uploadDir: path.resolve(env.UPLOAD_DIR || './uploads'),
  // S3-compatible object storage for uploads (src/lib/storage.js). Off unless endpoint, bucket and both keys are set.
  s3: {
    endpoint: env.S3_ENDPOINT || '',
    region: env.S3_REGION || 'us-east-1',
    bucket: env.S3_BUCKET || '',
    accessKeyId: env.S3_ACCESS_KEY || '',
    secretAccessKey: env.S3_SECRET_KEY || '',
    forcePathStyle: bool(env.S3_FORCE_PATH_STYLE, true),
    // object key = prefix + path inside UPLOAD_DIR; use a different prefix (e.g. dev/uploads/) on dev machines
    prefix: env.S3_PREFIX === undefined ? 'uploads/' : env.S3_PREFIX,
    // extra prefixes tried when serving a file that is not found under `prefix` (e.g. uploads/ on a dev machine)
    readPrefixes: (env.S3_READ_PREFIXES || '').split(',').map((s) => s.trim()).filter(Boolean),
    // copy files written into UPLOAD_DIR to the bucket automatically
    sync: bool(env.S3_SYNC, true),
    // top-level UPLOAD_DIR folders that only hold generated exports / temporary imports: never uploaded
    syncExclude: (env.S3_SYNC_EXCLUDE || 'AllExcelSheets,DownloadedExcel,WithdrawalsClubExcel,TopupRequestList,AllUploadsExcelFile')
      .split(',').map((s) => s.trim()).filter(Boolean),
    // full re-scan of UPLOAD_DIR (catches anything the file watcher missed)
    reconcileMinutes: parseInt(env.S3_SYNC_INTERVAL_MIN, 10) || 10,
  },
  app: {
    RechargeTokenKey: env.RECHARGE_TOKEN_KEY || '',
    server_key: env.FCM_SERVER_KEY || '',
    DID: env.DID || '1',
    PMID: env.PMID || '1',
    CompanyName: env.COMPANY_NAME || '',
    CompanyURL: env.COMPANY_URL || '',
    CompanyDomain: env.COMPANY_DOMAIN || '',
    CompanyInfoEmailId: env.COMPANY_INFO_EMAIL || '',
    CompanySupportEmailId: env.COMPANY_SUPPORT_EMAIL || '',
    CompanySendMailEmailId: env.COMPANY_SEND_MAIL_EMAIL || '',
    CompanyMailServer: env.COMPANY_MAIL_SERVER || '',
    CompanyMailPassword: env.COMPANY_MAIL_PASSWORD || '',
    CompanyMailServerPort: env.COMPANY_MAIL_SERVER_PORT || '587',
    CompanyContact: env.COMPANY_CONTACT || '',
    CompanyLogowithurl: env.COMPANY_LOGO_URL || '',
    CompanyResellerURL: env.COMPANY_RESELLER_URL || '',
    ComSendMail: env.COM_SEND_MAIL || '',
    GridPageSize: env.GRID_PAGE_SIZE || '50',
    GridNoPerPage: env.GRID_NO_PER_PAGE || '5',
    SendGridApiKey: env.SENDGRID_API_KEY || '',
    CompanySMSAPI: env.COMPANY_SMS_API || '',
    CompanySMSAPIUSERNAME: env.COMPANY_SMS_API_USERNAME || '',
    CompanySMSAPIPASSWORD: env.COMPANY_SMS_API_PASSWORD || '',
    CompanySMSAPISENDERID: env.COMPANY_SMS_API_SENDERID || '',
    CompanyTitle: env.COMPANY_TITLE || '',
    BuyerGUID: env.BUYER_GUID || '',
    BuyerPassword: env.BUYER_PASSWORD || '',
    CompanyResellerURLN: env.COMPANY_RESELLER_URLN || env.COMPANY_RESELLER_URL || '',
    CompanyREDIRECT: env.COMPANY_REDIRECT || '',
    BfxMailPassword: env.BFX_MAIL_PASSWORD || '',
    MasterCode: env.MASTER_CODE || '',
    NoReplyMail: env.NO_REPLY_MAIL || '',
    CompanyFaviconIcon: env.COMPANY_FAVICON_ICON || 'favicon.ico',
    CompanyLogo: env.COMPANY_LOGO || 'logo2.png',
    CompanyAdvertisement: '', CompanyServices: '', CompanyAPIUrl: env.COMPANY_API_URL || '',
    CompanyCurrency: '', CompanyOAUTHURL: '', CompanyVALIDURL: '', CompanySCOPE: '', CompanyCLIENTID: '',
    CompanyLOGOUT: env.COMPANY_LOGOUT || '',
    CompanyFacebookLink: env.COMPANY_FACEBOOK_LINK || '', CompanyGooglePlusLink: '',
    CompanyTwitterLink: env.COMPANY_TWITTER_LINK || '', CompanyPinterestLink: env.COMPANY_PINTEREST_LINK || '',
    CompanyLinkedinLink: env.COMPANY_LINKEDIN_LINK || '', DedicatedProductURL: '', CompanyAddress: '',
    TicketReplyAdmin: '', Playstorelink: env.PLAYSTORE_LINK || '',
    ProductCurrency: env.PRODUCT_CURRENCY || '',
    ProductCurrencySymbol: env.PRODUCT_CURRENCY_SYMBOL || '',
    Currency: env.CURRENCY || '',
    CompanyMerchantURL: env.COMPANY_MERCHANT_URL || '',
    AffiliateURL: env.AFFILIATE_URL || '',
    AdminURLforImage: env.ADMIN_URL_FOR_IMAGE || '',
    RechargeUrl: env.RECHARGE_URL || '',
    UtilityBaseUrl: env.UTILITY_BASE_URL || '',
    BillPayment: env.UTILITY_BASE_URL || '',
    MerchantLoginUrl: env.COMPANY_MERCHANT_URL || '',
    PaymentURL: env.PAYMENT_URL || '',
    PaymentGatewaySuccessURL: env.PAYMENT_GATEWAY_SUCCESS_URL || '',
    PaymentGatewayFailURL: env.PAYMENT_GATEWAY_FAIL_URL || '',
    ResellerLoginId: env.RESELLER_LOGIN_ID || '',
    taxtype: env.TAX_TYPE || 'Tax',
    ProductBvIntstatus: env.PRODUCT_BV_INTSTATUS || '1',
    ProductPvIntstatus: env.PRODUCT_PV_INTSTATUS || '0',
    ProductActivationPV: env.PRODUCT_ACTIVATION_PV || '0',
    ProductCashbackIntstatus: env.PRODUCT_CASHBACK_INTSTATUS || '0',
    UtilityBvIntstatus: env.UTILITY_BV_INTSTATUS || '0',
    UtilityPvIntstatus: env.UTILITY_PV_INTSTATUS || '0',
    latilongi: env.LATLONG || '',
    CompanyPGMerchantKey: env.PAYU_MERCHANT_KEY || '',
    CompanyPGSalt: env.PAYU_SALT || '',
    payunie: env.PAYUNIE_KEY || '',
    FACEBOOKCLIENTID: env.FACEBOOK_CLIENT_ID || '',
    FACEBOOKCLIENTSECRET: env.FACEBOOK_CLIENT_SECRET || '',
    SMSAPI: env.SMS_API || '',
    razorpayKeyId: env.RAZORPAY_KEY_ID || '',
    razorpayKeySecret: env.RAZORPAY_KEY_SECRET || '',
    // keys used by the DAL libs (values come from env only)
    PublicKey: env.COINPAYMENT_PUBLIC_KEY || '',
    PrivateKey: env.COINPAYMENT_PRIVATE_KEY || '',
    CurrencySymbol: env.CURRENCY_SYMBOL || '',
    DMTGoId: env.DMT_GOID || '',
    DMTApiKey: env.DMT_APIKEY || '',
    EzpayKey: env.EZPAY_KEY || '',
    NewDMTToken: env.NEWDMT_TOKEN || '',
    QuickoApiKey: env.QUICKO_API_KEY || '',
    FcmProjectId: env.FCM_PROJECT_ID || '',
    FcmServiceAccountFile: env.FCM_SERVICE_ACCOUNT_FILE || '',
    // legacy folder keys
    TicketCenterImage: 'TicketCenterImage',
    kycimage: 'KYC_Images',
    MemberImagePath: 'Member_Image',
    MemberKYCURL: env.MEMBER_KYC_URL || '',
    // ---- Franchise app keys (folder names default to the legacy upload folders; secrets come from env only) ----
    KYC_Images: 'KYC_Images',
    Kyc_Images: 'KYC_Images',
    ChallenImagePath: 'Challan',
    Challan_Image: 'Challan',
    CampaignImagePath: env.CAMPAIGN_IMAGE_PATH || 'CampaignImages',
    OriginalProductImages: 'Product_Images_Large',
    ThumbNailProductImages: 'ThumbNailProductImage',
    OriginalProductImage: 'Product_Images_Large',
    ThumbNailProductImage: 'ThumbNailProductImage',
    OriginalImage: 'Product_Images_Large',
    ThumbNailImage: 'ThumbNailProductImage',
    FolderPath: env.FOLDER_PATH || '',
    CompanyLogoPath: 'Company_Logo',
    CompanyHeaderPath: 'CompanyHeaderImage',
    AggrementImages: 'AggrementImages',
    ResellerAgreement: 'ResellerAgreement',
    OrderStatusUpdateTemplate: env.ORDER_STATUS_UPDATE_TEMPLATE || '',
    MERCHANT_KEY: env.PAYU_MERCHANT_KEY || '',
    SALT: env.PAYU_SALT || '',
    PAYU_URL: env.PAYU_URL || '',
    // Payment Gateway app (src/modules/gateway, src/lib/gateway): values were hard-coded in the legacy C#; supply them via env
    PayUGatewayTestKey: env.GATEWAY_PAYU_KEY || '',
    PayUGatewayTestSalt: env.GATEWAY_PAYU_SALT || '',
    GatewayRazorpayKeyId: env.GATEWAY_RAZORPAY_KEY_ID || '',
    GatewayRazorpayKeySecret: env.GATEWAY_RAZORPAY_KEY_SECRET || '',
    SmsJustPassword: env.SMSJUST_PASSWORD || '',
    // MLM admin panel (src/modules/admin, src/lib/admin): values were hard-coded in the legacy C#; supply them via env
    IpInfoDbApiKey: env.IPINFODB_API_KEY || '',
    AdminLoginUrl: env.ADMIN_LOGIN_URL || '',
    DynamicPagging: env.DYNAMIC_PAGGING || '100', // legacy Web.config value
    CryptoInboxMailUser: env.CRYPTO_INBOX_MAIL_USER || '',
    CryptoInboxMailPassword: env.CRYPTO_INBOX_MAIL_PASSWORD || '',
    CryptoInboxMailHost: env.CRYPTO_INBOX_MAIL_HOST || '',
    CryptoInboxMailFrom: env.CRYPTO_INBOX_MAIL_FROM || '',
    TextMailUser: env.TEXT_MAIL_USER || '',
    TextMailPassword: env.TEXT_MAIL_PASSWORD || '',
    TextMailHost: env.TEXT_MAIL_HOST || '',
    TextMailFrom: env.TEXT_MAIL_FROM || '',
    WalletAPIURL: env.WALLET_API_URL || '',
    EsPayAESKey: env.ESPAY_AES_KEY || '',
    SMPT_HOST: env.SMTP_HOST || '',
    SMPT_PORT: env.SMTP_PORT || '587',
    SMPT_Username: env.SMTP_USERNAME || '',
    SMPT_Password: env.SMTP_PASSWORD || '',
    SMTP_EnableSSL: env.SMTP_ENABLE_SSL || 'false',
    MailBccAddress: env.MAIL_BCC_ADDRESS || '',
    CompanyAdminURL: env.COMPANY_ADMIN_URL || '',
    Logo: env.COMPANY_LOGO_FILE || '',
    UtilityMailHost: env.UTILITY_MAIL_HOST || '', UtilityMailUser: env.UTILITY_MAIL_USER || '',
    UtilityMailPassword: env.UTILITY_MAIL_PASSWORD || '', UtilityMailFrom: env.UTILITY_MAIL_FROM || '',
    Ticket_Apiurl: env.TICKET_API_URL || '',
    ShoppingSite: env.SHOPPING_SITE_URL || '',
    NotificationAPI: env.NOTIFICATION_API_URL || '',
    ShipRocketEmail: env.SHIPROCKET_EMAIL || '',
    ShipRocketPassword: env.SHIPROCKET_PASSWORD || '',
    MemberDocPath: 'Member_Documents',
    secretkey: env.RECAPTCHA_SECRET || '',
    BFXAPIKey: env.BFX_WALLET_API_KEY || '',
    BFXApiKey: env.BFX_WALLET_API_KEY || '',
    BlueFoxAPITokenKey: env.BLUEFOX_API_TOKEN_KEY || '',
    LogPath: env.LOG_PATH || 'logs',
    BFXWalletApiKey: env.BFX_WALLET_API_KEY || '', BFXWalletUrl: env.BFX_WALLET_URL || '',
    BluefoxAPITokenKey: env.BLUEFOX_API_TOKEN_KEY || '',
    Baseurl1: env.BASE_URL_1 || '', Baseurl2: env.BASE_URL_2 || '', Baseurl3: env.BASE_URL_3 || '',
    // ---- Shopping Portal keys (ClusterofferShopingPortal Web.config; secrets come from env only) ----
    Website: env.PORTAL_WEBSITE || 'https://clusteroffer.com',
    Weburl: env.PORTAL_WEBURL || 'https://clusteroffer.com/',
    AppURL: env.PORTAL_APP_URL || 'https://clusteroffer.com/Kreazlife_app.apk',
    DelasImagePath: env.DEALS_IMAGE_PATH || 'Deals_Images',
    DelasThumbleImagePath: env.DEALS_THUMB_IMAGE_PATH || 'DealsThumble_Images',
    PayPalBusinessEmail: env.PAYPAL_BUSINESS_EMAIL || '',
    PayPalApiUserName: env.PAYPAL_API_USERNAME || '',
    PayPalApiPassword: env.PAYPAL_API_PASSWORD || '',
    PayPalApiSignature: env.PAYPAL_API_SIGNATURE || '',
    TemplateSheetPassword: env.TEMPLATE_SHEET_PASSWORD || '',
  },
};
