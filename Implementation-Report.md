# CampusPass Implementation Report

**Course:** CS344 Web Engineering · **Project:** NUST event discovery, ticketing and verified entry  
**Status:** Local classroom build · **Run:** Node.js 22.5+, `npm install`, `npm start`

## Project recap and changes since design

CampusPass lets students discover campus events and submit bookings, organizers verify payments, marketing members record counter sales, and gate staff validate one-time QR tickets. Assignment 2 established event discovery, booking, admin, marketing and scanner journeys with a black, red and yellow visual identity. The implementation preserves that palette, its Anton / Space Grotesk / IBM Plex Mono typography, and responsive layouts. The main change is that SQLite and role-protected server workflows now drive those journeys rather than prototype-only state.

## Technology and architecture

The front end uses semantic HTML5, external CSS and browser JavaScript. Node.js 22 and Express 5 provide the API; Node's built-in SQLite module stores application records. Multer limits and parses uploads, `qrcode` generates ticket QR images, `html5-qrcode` supports camera scanning, and Nodemailer can send email when SMTP is configured.

```text
Browser (HTML/CSS/JS) → Express API (validation, sessions, role checks) → SQLite
                                                    ├─ private payment-proof files
                                                    └─ optional SMTP provider
```

Public pages read open events from SQLite. Staff requests carry an HttpOnly session cookie. Buyers receive a random access key; only its SHA-256 hash is stored. Proof files remain outside the static web root and are retrievable only through an admin-authorized endpoint.

## SRS functional-requirement coverage

| Req. | Requirement | Implementation / state |
|---|---|---|
| FR1 | Admin sign-in and event management | Admin creates, edits, closes and reopens events with payment instructions. Implemented. |
| FR2 | Public listings, availability and sold-out handling | Database-backed search, category filters and reserved inventory. Implemented. |
| FR3 | Buyer identity and validation | Name, CMS ID, phone and email are validated server-side. Implemented. |
| FR4 | Payment instructions, transaction reference and proof | Event instructions; unique reference; PNG/JPG/PDF proof, up to 5 MB. Implemented. |
| FR5 | Pending booking and duplicate prevention | Pending reservation and unique transaction reference. Implemented. |
| FR6 | Import bank record | CSV with transaction ID, amount and optional date. PDF parsing is not supported; export PDF statements to CSV first. Partial format support. |
| FR7 | Match and review payments | Exact reference and amount matching; unmatched manual approval requires a reason. Implemented. |
| FR8 | Issue and email verified QR ticket | Approval creates a unique QR ticket; email requires SMTP configuration. QR implemented; delivery conditional. |
| FR9 | Notify rejected buyer | Rejection state/note and optional email with support contact. Email requires SMTP configuration. |
| FR10 | Gate login and QR scanning | Gate role, camera scanner on secure context, and manual-token fallback. Implemented. |
| FR11 | One-time validation | First valid scan records entry; repeat and unknown tokens are rejected. Implemented. |
| FR12 | Organizer dashboard | Pending/verified/rejected totals, inventory and scan count. Implemented. |
| FR13 | Marketing accounts and event assignment | Admin creates/deactivates staff and assigns marketing users to events. Implemented. |
| FR14 | Counter sale form | Assigned-event sale form captures buyer details and payment method. Implemented. |
| FR15 | Immediate cash ticket | Cash sales create approved QR tickets; email remains conditional on SMTP. |
| FR16 | Transfer counter sale review | Transfer sale remains pending and uses shared bank matching and review. Implemented. |
| FR17 | Seller settlements and unpaid-ticket action | Seller balances and handovers are recorded; eligible unscanned cash tickets can be revoked. Implemented. |

CampusPass records payment references and proof; it does not process payments. Email delivery is optional. Sessions are in memory and end when the process restarts. These are classroom scope limits, not claims of production readiness.

## Database and request lifecycle

| Table | Purpose and relationships |
|---|---|
| `events` | Event details, price, ticket limit, payment instructions and open/closed status. |
| `users` | Unique staff email, role, salted password hash and active flag. |
| `event_marketing` | Many-to-many marketing-user/event assignments. |
| `bookings` | Buyer/event details, transaction, proof filename, status, token hash, sale source, seller and email state. |
| `bank_transactions` | Unique imported reference, amount and date. |
| `scans` | Unique ticket token, gate user and first scan time. |
| `settlements` | Seller, event, handover amount, admin and timestamp. |

For a buyer booking, the browser submits form data and proof to Express. The server validates required fields, event state, file signature, transaction uniqueness and inventory. A SQLite transaction reserves a ticket and stores the proof privately. The browser receives a pending status and private access key. Later, the admin imports a CSV; the server matches reference and amount. Approval issues a random token and QR, while the gate endpoint records only the first scan.

| Example request | Response | Meaning |
|---|---|---|
| `POST /api/bookings` with valid multipart buyer data and proof | `201`, pending booking and access token | Booking persisted and inventory reserved. |
| `PATCH /api/bookings/:id` approving an unmatched payment without reason | `409` | Manual approval requires an explanation. |
| `POST /api/scan` with a valid unused token | `200`, `state: "valid"` and holder/event details | First scan accepted and recorded. |
| `POST /api/scan` with the same token again | `409`, `state: "duplicate"` | Repeat entry rejected. |

## Security measures

- Salted scrypt password hashes, HttpOnly staff sessions, role checks and login throttling address password exposure, unauthorized actions and repeated guessing.
- Prepared SQL statements and server-side validation address SQL injection and forged or malformed input.
- Private, size-limited, signature-checked proof uploads reduce exposure of payment evidence and reject unsupported files.
- Random buyer and ticket tokens, hashed buyer keys and unique scan records protect buyer ticket access and prevent token guessing or duplicate entry.
- HTTPS must be provided by the hosting layer for external use; this local submission does not claim deployed HTTPS.

## Front-end evidence, responsiveness and audit

The report PDF includes desktop and mobile screenshots of home, events, event detail, booking, confirmation, tickets, admin, marketing, counter sale, scanner and FAQ pages. Screenshots are in `screenshots/final/` (1440 px desktop and 390 px mobile). The Lighthouse artifacts in `audit/` report performance 80→100 and accessibility 95→100; best practices stayed 96 and SEO stayed 100. The captured improvements are local evidence and should be rerun on a final hosted deployment if the delivery environment changes.

## Test matrix and verification

| SRS group | Steps and expected behavior | Recorded result |
|---|---|---|
| FR1–2 | Create/manage events, search public listings and check remaining inventory. | Pass in existing integration/browser evidence. |
| FR3–5 | Submit validated buyer identity/proof; duplicate reference is refused; booking remains pending. | Pass in existing integration evidence. |
| FR6–7 | Import matching CSV; unmatched approval requires a reason. | Pass in existing integration evidence. |
| FR8–9 | Approve/reject and inspect QR/email state. | QR/status path covered; live SMTP delivery not verified. |
| FR10–12 | Test role-protected scanner, first/repeat/unknown tokens and dashboard counts. | Pass in existing integration evidence. |
| FR13–14 | Assign marketing user and record assigned-event sale. | Pass in existing integration evidence. |
| FR15–17 | Record cash/transfer sale; inspect ticket, settlement and eligible revoke behavior. | Pass in existing integration evidence. |

The checked-in report records `npm test` passing against an isolated temporary database. This editing session did not rerun tests. The integration flow covers role restrictions, proof handling, buyer access keys, CSV matching, approval/QR issue, counter sales, settlement and valid/duplicate/invalid gate scans. External SMTP delivery and deployed HTTPS remain unverified.

## Version control, contributions and lessons

The supplied workspace has no usable shared Git history or remote URL. The group must add its real repository link and commit/branch/review evidence; this report does not claim that evidence. The proposal/design records the following *proposed allocations*, which members must confirm against their actual work:

| Member / ID | Proposed responsibility |
|---|---|
| Hanan Majeed · 519166 | Coordination, backend, database, login and role checks. |
| Anas Norani · 501231 | Front end, event pages, purchase and staff screens. |
| Noor-ul-Saba · 511551 | QR, email, transaction matching, testing and documentation. |

Key lessons: keep prices, inventory and ticket state authoritative on the server; make payment decisions auditable; and use random capability tokens carefully for buyer-owned records. Before public use, configure HTTPS, persistent session storage, organizer-verified payment instructions and SMTP, and rehearse the complete live demo. The sample events are demonstration content and must be checked before any public use.
