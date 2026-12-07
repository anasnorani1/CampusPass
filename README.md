# CampusPass

CampusPass is a NUST event discovery and verified-entry project. It includes a responsive browser application, an Express API, and SQLite persistence. The implemented workflow covers public event discovery, buyer payment-proof submission, admin review and CSV bank matching, marketing counter sales and cash settlement, and gate QR validation.

## Run locally

Requirements: Node.js 22.5 or newer (for the built-in `node:sqlite` module).

```sh
npm install
npm start
```

Open <http://localhost:3000>. The first server launch creates `campuspass.sqlite`, the schema, and four sample events. For a fresh demonstration database, stop the server and run:

```sh
npm run setup:demo
```

The setup command creates an admin, marketing, and gate account with random one-time passwords, then prints the credentials in the terminal. Save them before closing the terminal. Re-running the command leaves existing accounts and passwords unchanged. Admins can create more staff accounts from the Staff page.

Staff sign-in is available at <http://localhost:3000/#login>. The buyer experience does not require an account. `npm test` runs the database-backed API integration flow using isolated temporary data.

## Configure email delivery

Ticket and rejection emails are sent when SMTP environment variables are configured. Copy `.env.example` to `.env`, edit it, and load the values with `. ./.env` in the terminal before starting Node (Node does not automatically load `.env` in this project). Use a trusted SMTP provider and keep credentials private. Without configuration, email status is recorded as `not-configured`; ticket QR codes remain available in the app.

Payment instructions belong to each event and are editable by an admin. The sample events intentionally contain no real account or wallet details. Configure verified instructions before accepting payments. CampusPass does not process payment itself.

## Main pages

- `/#home` — landing page
- `/#events` — public event discovery, search and categories
- `/#event/rang` — sample event details (`rang`, `mehfil`, `makers`, `cup`)
- `/#book/rang` — booking form and private payment-proof upload
- `/#confirmation` and `/#tickets` — booking status and buyer-owned QR tickets
- `/#login` — staff login
- `/#admin` — booking review and event inventory
- `/#manage-events`, `/#bank`, `/#staff`, `/#settlement` — admin operations
- `/#marketing` and `/#counter` — seller summary and counter sale
- `/#scanner` — camera or manual ticket validation

## Roles and data handling

- **Admin:** manage events and staff, import bank CSV records, review bookings/proofs, track inventory, record cash handovers, and revoke eligible unscanned cash tickets.
- **Marketing:** view assigned events, record cash or bank-transfer sales, issue immediate cash tickets, and review their sale and settlement totals.
- **Gate:** scan ticket QR tokens and see the holder name, CMS ID, and event for a valid first scan. A second scan is rejected.
- **Buyer:** submit name, CMS ID, phone, email, transaction reference, and a PNG/JPG/PDF proof (up to 5 MB). The browser receives a private access key so only that browser can retrieve the booking status and ticket.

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
- `tests/server.test.js` — API integration workflow
- `audit/` and `screenshots/` — project evidence and design captures

The implementation report maps all 17 proposal SRS functional requirements, records scope limits, includes desktop and mobile page evidence, the data model, test matrix, performance/accessibility audit scores, and the proposal's contribution allocations. Confirm the contribution allocations against actual work before submission. The workspace has no shared Git history or remote URL, so repository/commit evidence still needs to come from the group repository.

## Run and reset notes

The SQLite database and private upload directory are local runtime data and are excluded from version control. To reset a demo, stop the server and remove `campuspass.sqlite` plus `private_uploads/`, then run `npm start` followed by `npm run setup:demo`. This permanently deletes local demo records and uploaded proofs.
