# TGRNET — فروشگاه و پنل مدیریت VPN

<p align="center">
  <strong>فروشگاه تحت وب سرویس‌های VPN با Cloudflare Workers و D1</strong><br>
  اتصال مستقیم به دیتابیس ربات تلگرام برای مدیریت یکپارچه کاربران، سفارش‌ها و سرویس‌ها
</p>

<p align="center">
  <a href="https://github.com/AmirLabs1796/TGRNET">GitHub</a>
  ·
  <a href="https://github.com/AmirLabs1796/TGRNET/issues">گزارش مشکل و پیشنهاد</a>
</p>

---

## فارسی

### معرفی

**TGRNET** یک وب‌سایت فروش و مدیریت سرویس VPN است که به‌صورت Cloudflare Worker اجرا می‌شود. سایت از دیتابیس D1 مشترک با ربات تلگرام استفاده می‌کند؛ بنابراین اطلاعات اصلی کاربران، سفارش‌ها، سرویس‌ها، تنظیمات، تخفیف‌ها و مدیران میان سایت و ربات هماهنگ می‌ماند.

این مخزن شامل سورس Worker در مسیر `src/index.js` است.

### امکانات

- صفحه معرفی و ورود کاربران
- ورود با شناسه عددی تلگرام و کد یک‌بارمصرف ارسال‌شده توسط ربات
- فروش سرویس جدید و تمدید سرویس
- پرداخت کارت‌به‌کارت و بارگذاری تصویر رسید
- نمایش سفارش‌ها و سرویس‌های مشتری
- پنل مدیریت سفارش‌ها و بررسی رسیدها
- اتصال به پنل PasarGuard برای مدیریت سرویس‌ها
- مدیریت قیمت، حجم‌ها و مدت‌های قابل فروش با تنظیمات مشترک ربات
- ساخت و مدیریت کد تخفیف
- مدیریت مدیران
- سیستم تیکت پشتیبانی
- ابزارهای پشتیبان‌گیری ارائه‌شده در پنل مدیریت

### فناوری‌ها

- Cloudflare Workers
- Cloudflare D1
- JavaScript و Web APIs
- Telegram Bot API
- PasarGuard API

### ساختار مخزن

```text
TGRNET/
├── README.md
└── src/
    └── index.js
```

### پیش‌نیازها

برای راه‌اندازی به موارد زیر نیاز دارید:

1. حساب Cloudflare با امکان ساخت Worker و D1 Database
2. ربات تلگرام و توکن آن
3. دیتابیس D1 مورد استفاده ربات تلگرام
4. مقدار `APP_SECRET` یکسان با مقداری که ربات استفاده می‌کند
5. شناسه عددی مالک ربات/سایت

> **نکته مهم:** سایت برای کارکرد یکپارچه باید به همان دیتابیس D1 ربات متصل شود. استفاده از دیتابیس جداگانه باعث جدا شدن اطلاعات سایت و ربات می‌شود.

### متغیرهای محیطی و اتصال D1

در Cloudflare Dashboard وارد Worker شوید و از بخش **Settings → Variables and Secrets** موارد زیر را تنظیم کنید.

| نام | نوع | توضیح |
|---|---|---|
| `DB` | D1 binding | اتصال به دیتابیس مشترک ربات |
| `TELEGRAM_BOT_TOKEN` | Secret | توکن ربات تلگرام |
| `APP_SECRET` | Secret | دقیقاً همان راز برنامه در ربات |
| `OWNER_ID` | Variable | شناسه عددی مالک |
| `ADMIN_IDS` | Variable، اختیاری | شناسه مدیران اضافه، جداشده با کاما |
| `BOT_USERNAME` | Variable، اختیاری | نام کاربری ربات |
| `SUPPORT_USERNAME` | Variable، اختیاری | نام کاربری پشتیبانی |

مقادیر واقعی توکن‌ها و Secretها را در فایل‌های مخزن قرار ندهید و آن‌ها را در اختیار دیگران نگذارید.

### راه‌اندازی و Deploy

راهنمای مرحله‌به‌مرحله اتصال D1، تنظیم متغیرها و انتشار Worker در فایل زیر قرار دارد:

**[راهنمای نصب و Deploy](docs/DEPLOY.md)**

خلاصه مراحل:

1. یک Worker در Cloudflare ایجاد کنید.
2. محتوای فایل `src/index.js` را به‌عنوان کد Worker قرار دهید.
3. در تنظیمات Worker، binding دیتابیس را با نام دقیق `DB` به دیتابیس D1 ربات متصل کنید.
4. متغیرها و Secretهای موردنیاز را طبق جدول بالا تنظیم کنید.
5. Worker را Deploy کنید و مسیرهای ورود، فروشگاه و پنل مدیریت را بررسی کنید.

### نکات امنیتی

- توکن ربات و `APP_SECRET` باید فقط به‌صورت Secret در Cloudflare ذخیره شوند.
- از انتشار فایل‌های حاوی رمز، توکن یا اطلاعات خصوصی خودداری کنید.
- برای یکپارچگی داده‌ها، دیتابیس D1 سایت و ربات باید یکسان باشد.
- قبل از تغییرات مهم روی دیتابیس مشترک، از آن نسخه پشتیبان تهیه کنید.
- دسترسی مدیران را فقط به شناسه‌های مورداعتماد بدهید.

### مشارکت و گزارش مشکل

برای گزارش خطا یا پیشنهاد قابلیت جدید، از بخش [Issues](https://github.com/AmirLabs1796/TGRNET/issues) استفاده کنید.

---

## English

### Overview

**TGRNET** is a VPN sales and customer-management website running on Cloudflare Workers. It shares the same Cloudflare D1 database with its Telegram bot, keeping core users, orders, services, settings, discounts, and administrator data synchronized between the website and the bot.

The Worker source code is located at `src/index.js`.

### Features

- Landing page and customer login
- Telegram ID login with a one-time code delivered by the bot
- New service purchases and service renewals
- Card-to-card payment and receipt uploads
- Customer order and service views
- Admin order management and receipt review
- PasarGuard panel integration
- Shared pricing, volume, and duration settings
- Discount-code management
- Administrator management
- Customer support ticket system
- Backup tools available in the admin panel

### Tech Stack

- Cloudflare Workers
- Cloudflare D1
- JavaScript and Web APIs
- Telegram Bot API
- PasarGuard API

### Requirements

- A Cloudflare account with Workers and D1 access
- A Telegram bot and its bot token
- The same D1 database used by the Telegram bot
- The exact same `APP_SECRET` configured in the bot
- The numeric Telegram ID of the owner

> **Important:** Bind the website to the bot's existing D1 database. Using a separate database will split website and bot data.

### Environment Configuration

Configure the following under **Cloudflare Dashboard → Worker → Settings → Variables and Secrets**.

| Name | Type | Description |
|---|---|---|
| `DB` | D1 binding | Binding to the shared bot database |
| `TELEGRAM_BOT_TOKEN` | Secret | Telegram bot token |
| `APP_SECRET` | Secret | Must exactly match the bot's application secret |
| `OWNER_ID` | Variable | Numeric Telegram ID of the owner |
| `ADMIN_IDS` | Optional variable | Additional admin IDs, comma-separated |
| `BOT_USERNAME` | Optional variable | Telegram bot username |
| `SUPPORT_USERNAME` | Optional variable | Support account username |

Never commit real tokens, passwords, or application secrets to this repository.

### Deployment

See **[Deployment Guide](docs/DEPLOY.md)** for the setup steps.

In short:

1. Create a Cloudflare Worker.
2. Add the contents of `src/index.js` as the Worker code.
3. Add a D1 binding named exactly `DB` and select the bot's existing database.
4. Configure the required variables and secrets.
5. Deploy the Worker and test the customer and admin flows.

### Security

- Store credentials only as Cloudflare Secrets.
- Do not publish private tokens or passwords.
- Back up the shared D1 database before significant changes.
- Grant admin access only to trusted Telegram IDs.

### Issues and Contributions

Please use [GitHub Issues](https://github.com/AmirLabs1796/TGRNET/issues) to report bugs or suggest improvements.

---

<p align="center">
  Made for TGRNET
</p>
