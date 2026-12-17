# CampusPass

CampusPass is a NUST event discovery and verified-entry project. It includes a responsive browser application, an Express API, SQLite for local development, and optional Supabase Postgres and private Storage for hosted persistence. The implemented workflow covers public event discovery, buyer account sign-up and sign-in, account-linked bookings and ticket dashboards, payment review, Safepay card checkout, staff operations, counter sales, and gate QR validation.


## Run locally

Requirements: Node.js 22.5 or newer (for the built-in `node:sqlite` module).

```sh
npm install
npm start
```

Open <http://localhost:3000>. Without `DATABASE_URL`, the first server launch creates `campuspass.sqlite`, the schema, and four sample events. For a fresh local demonstration database, stop the server and run:

```sh
npm run setup:demo
```

The setup command creates an admin, marketing, and gate account with random one-time passwords, then prints the credentials in the terminal. Save them before closing the terminal. Re-running the command leaves existing accounts and passwords unchanged. Admins can create more staff accounts from the Staff page.

Buyer sign-up and sign-in are available at <http://localhost:3000/#account>; booking requires a buyer account. My Tickets and the account dashboard show bookings linked to the signed-in buyer. Staff keep their separate role-based access and can sign in when opening a protected staff page.

Buyers can also sign in with Google through Supabase Auth. Configure the Google provider in Supabase Authentication → Sign In / Providers, then add the app URL to Authentication → URL Configuration. In Google Cloud Console, create a Web application OAuth client, set the CampusPass URL as an authorized JavaScript origin, and use the Supabase project's Auth callback URL as the authorized redirect URI. Enter the Google client ID and secret only in Supabase. Add `SUPABASE_PUBLISHABLE_KEY` to Vercel; the key is safe for browser use, while `SUPABASE_SECRET_KEY` stays server-side. The first Google sign-in asks for CMS ID and phone, then links the verified Google email to the buyer account. Configure `https://campus-pass-kohl.vercel.app/` as the production redirect URL; add `http://localhost:3000/**` for local development and an appropriate Vercel preview wildcard if needed. See the [Supabase Google sign-in guide](https://supabase.com/docs/guides/auth/social-sign-in/auth-google) and [redirect URL guide](https://supabase.com/docs/guides/auth/redirect-urls).

## Free hosted persistence (Supabase + Render)

The Render Free filesystem is temporary, so do not use it for the production database or payment proofs. Supabase Free provides Postgres and Storage; its free project can pause after a period of inactivity. The app uses Postgres whenever `DATABASE_URL` is set, and keeps uploaded proofs in the private Supabase bucket when storage is configured.

For the Vercel deployment, copy the **Transaction pooler** connection string from Supabase **Connect** (port 6543) into Vercel as `DATABASE_URL`; this app keeps one client connection per serverless instance and uses ordinary transactions without named prepared statements. For a long-running local Node process, the Session pooler (port 5432) can also be used. Add `SUPABASE_URL` from Project Settings → API, and a server-side `SUPABASE_SECRET_KEY` (`sb_secret_...`) from the API keys page. Set `SUPABASE_STORAGE_BUCKET=payment-proofs` and `CAMPUSPASS_STORAGE=supabase`. Keep the bucket private and restrict uploads to PNG, JPG/JPEG, and PDF with a 3 MB limit. Never put the database password or secret key in browser code, Git, or chat. Set hosted values in Vercel's Environment Variables; no persistent host disk or paid plan is needed.

The app creates its tables and sample events on first startup. Create the first production admin locally with the Supabase `DATABASE_URL` and admin values in your shell environment, using `npm run create:admin`. Do not use the demo account generator against production. After adding the environment values in Render, deploy the feature branch only after reviewing it, then check `/api/health` reports `supabase-postgres` and verify an uploaded proof remains available after a service restart.

Add these variables in Render:

| Variable | Value |
|---|---|
| `DATABASE_URL` | Supabase Session pooler connection string |
| `SUPABASE_URL` | Supabase Project URL |
| `SUPABASE_SECRET_KEY` | Supabase server-side secret key |
| `SUPABASE_STORAGE_BUCKET` | `payment-proofs` |
| `CAMPUSPASS_STORAGE` | `supabase` |

Use the Render Environment page's secret input for credentials. The `.env.example` contains placeholders only.

### Vercel hosting

This repository is also prepared for Vercel's Node/Express deployment: `server.js` exports the Express app, the HTML template is kept outside the `public/` static directory so the home page can load database-backed events, and the QR scanner library is served as a static asset. Import the private GitHub repository into a Vercel Hobby project (free for personal, non-commercial use). Choose the `feature/supabase-persistence` branch until it is merged to `main`, then add the Supabase variables in Project Settings → Environment Variables for Production and Preview. Include `SUPABASE_PUBLISHABLE_KEY` to enable the Google button; this is the browser-safe key, while the secret key must remain server-side. Keep the Vercel project on Hobby; do not enable a paid plan. Supabase Free may pause after inactivity, so open its dashboard before a demo if the service is asleep.

## Configure email delivery

Ticket and rejection emails are sent when SMTP environment variables are configured. Copy `.env.example` to `.env`, edit it, and load the values with `. ./.env` in the terminal before starting Node (Node does not automatically load `.env` in this project). Use a trusted SMTP provider and keep credentials private. Without configuration, email status is recorded as `not-configured`; ticket QR codes remain available in the app.

Payment instructions belong to each event and are editable by an admin. The sample events intentionally contain no real account or wallet details. CampusPass supports the existing manual proof-and-review workflow and an optional Safepay hosted card checkout in **sandbox mode only**. The card number and security code are entered on Safepay, never sent through CampusPass. A verified Safepay webhook and server-side status check are required before a QR ticket is issued.

### Test card checkout (Safepay sandbox)

Create a free Safepay sandbox account, then add `SAFEPAY_PUBLIC_KEY`, `SAFEPAY_SECRET_KEY`, and `SAFEPAY_WEBHOOK_SECRET` in Vercel → Project → Settings → Environment Variables. Set `CAMPUSPASS_BASE_URL` to the deployed site URL. Do not use production keys; this implementation deliberately uses Safepay's sandbox API host. In the Safepay **sandbox** dashboard, add a webhook endpoint:

```text
https://campus-pass-kohl.vercel.app/api/webhooks/safepay
```

Subscribe it to `payment.succeeded` and `payment.failed`. Copy that endpoint's shared secret into `SAFEPAY_WEBHOOK_SECRET`. Redeploy after setting the variables.

Safepay's published sandbox cards include:

| Scenario | Card number |
|---|---|
| Visa success | `4111 1111 1111 1111` |
| Mastercard success | `5555 5555 5555 4444` |
| Visa 3-D Secure success | `4456 5300 0000 1096` |
| Mastercard 3-D Secure success | `5200 0000 0000 1096` |
| Visa authentication failure | `4456 5300 0000 1104` |
| Mastercard authentication failure | `5200 0000 0000 1104` |

For sandbox cards, use any future expiry and CVV `123`. These are test values only and must never be entered in a production payment form. See Safepay's [test card reference](https://safepay.alihamas.pk/docs/developers/safepay/test-cards).

## Main pages

- `/#home` — landing page
- `/#events` — public event discovery, search and categories
- `/#event/rang` — sample event details (`rang`, `mehfil`, `makers`, `cup`)
- `/#book/rang` — booking form and private payment-proof upload
- `/#account` — buyer sign-in and personal dashboard
- `/#account/signup` — create a buyer account
- `/#confirmation` and `/#tickets` — booking status and account-owned QR tickets
- `/#login` — staff login reached from protected staff routes
- `/#admin` — booking review and event inventory
- `/#manage-events`, `/#bank`, `/#staff`, `/#settlement` — admin operations
- `/#marketing` and `/#counter` — seller summary and counter sale
- `/#scanner` — camera or manual ticket validation

## Roles and data handling

- **Admin:** manage events and staff, import bank CSV records, review bookings/proofs, track inventory, record cash handovers, and revoke eligible unscanned cash tickets.
- **Marketing:** view assigned events, record cash or bank-transfer sales, issue immediate cash tickets, and review their sale and settlement totals.
- **Gate:** scan ticket QR tokens and see the holder name, CMS ID, and event for a valid first scan. A second scan is rejected.
- **Buyer:** submit name, CMS ID, phone, email, transaction reference, and a PNG/JPG/PDF proof (up to 3 MB, leaving room under Vercel's function request-body limit). The browser receives a private access key so only that browser can retrieve the booking status and ticket.

Passwords use salted scrypt hashes. Staff routes enforce roles; login attempts are rate-limited; payment proofs are stored outside the public static directory; transaction IDs and scans are unique; ticket issuance and inventory changes are server-controlled. Sessions are held in process memory and expire after eight hours, so a server restart signs staff out. Use HTTPS for any non-local deployment and for camera access outside localhost. This classroom project has not been deployed or penetration-tested for production.

## Bank CSV format

Upload a CSV containing `transaction_id` and `amount` headers; `date` is optional. The transaction reference and amount must both match a pending booking for an automatic match. An admin may still make a manual decision but must enter a reason for approval when the bank record is unmatched or mismatched. PDF statements are not supported; export bank transactions to CSV first.

## SMTP variables

| Variable | Purpose |
|---|---|
| `SMTP_HOST` | SMTP server hostname |
| `SMTP_PORT` | SMTP port (defaults to 587) |
| `SMTP_SECURE` | `true` for implicit TLS |
| `SMTP_USER` / `SMTP_PASS` | SMTP login, if required |
| `SMTP_FROM` | Sender address |
| `SUPPORT_PHONE` | Contact shown in rejection email |

## Project files

- [Implementation report (PDF)](Implementation-Report.pdf) and [Markdown source](Implementation-Report.md)
- [Complete implementation submission ZIP](CampusPass_Implementation_Submission.zip)
- [Presentation guide](Presentation-Guide.md)
- [Assignment 2 design report](Assignment-2-Report.md)
- `public/` — app, styles, locally hosted fonts
- `server.js` — API, authentication, persistence, ticket and email logic
- `scripts/setup-demo-accounts.js` — generates one-time local demo credentials
- `scripts/create-admin.js` — creates the first administrator for a configured database
- `tests/server.test.js` — API integration workflow
- `audit/` and `screenshots/` — project evidence and design captures

The implementation report maps all 17 proposal SRS functional requirements, records scope limits, includes desktop and mobile page evidence, the data model, test matrix, performance/accessibility audit scores, and the proposal's contribution allocations. Confirm the contribution allocations against actual work before submission. The project is being versioned in the private `anasnorani1/CampusPass` repository.

## Run and reset notes

The SQLite database and private upload directory are local runtime data and are excluded from version control. To reset a demo, stop the server and remove `campuspass.sqlite` plus `private_uploads/`, then run `npm start` followed by `npm run setup:demo`. This permanently deletes local demo records and uploaded proofs.
