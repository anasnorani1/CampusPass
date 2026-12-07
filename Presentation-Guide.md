# CampusPass — Final Presentation Guide

Use a local run unless the team has a verified deployment. Start with `npm install`, `npm start`, then stop the server and run `npm run setup:demo`. Save the one-time credentials printed by setup. SMTP delivery is optional; no delivery is claimed unless configured.

## Suggested 11-minute sequence

| Time | Section | Show |
|---:|---|---|
| 0:00–1:00 | Project | CampusPass purpose, NUST student/society/gate journeys, scope |
| 1:00–2:00 | Architecture | Browser → Express → SQLite; authentication and role checks; QR generation |
| 2:00–4:00 | Buyer | Discover event, submit identity, transaction reference and payment proof; show pending ticket |
| 4:00–6:00 | Admin | Import a matching CSV record, review the booking, show the issued QR and inventory |
| 6:00–7:30 | Marketing | Record a cash sale and show its immediate ticket and seller balance |
| 7:30–8:30 | Gate | Scan or manually enter token; repeat it and show duplicate rejection |
| 8:30–10:00 | Engineering | Explain role authorization, private uploads, buyer access token and one-time scan constraint |
| 10:00–11:00 | Scope | Show automated API test and describe SMTP, HTTPS deployment and CSV boundaries honestly |

## Demo preparation

1. Use the random staff credentials printed by `npm run setup:demo`; do not put them in the report or repository.
2. In Admin → Events, edit payment instructions to organizer-approved values if demonstrating the booking flow. Never use real payment details in screenshots or sample documents.
3. Submit a booking with a PNG/JPG/PDF proof and a unique transaction reference.
4. Prepare a CSV file such as:

```csv
transaction_id,amount,date
DEMO-TX-101,850,2026-12-01
```

Use the same unique reference and exact amount entered in the booking. Import via Admin → Bank Record, then verify the matching booking.
5. Show the QR under My Tickets, log in to Gate, scan it (camera needs browser permission; manual token is available), then repeat to show duplicate rejection.
6. In Marketing, record a cash sale and inspect the immediate QR and cash owed. Use Admin → Settlements to record a handover.

## Architecture and security talking points

- Server-side validation calculates ticket prices and maintains reserved inventory for pending and approved bookings.
- Staff passwords use salted scrypt hashes; staff endpoints enforce admin, marketing or gate roles.
- Payment proofs are size-limited, signature-checked and stored outside the public directory. Only admins can retrieve them.
- Buyer access tokens are random; only their hashes are stored. The browser can retrieve only bookings linked to its token.
- The transaction reference and exact amount are used for imported CSV matching. Manual approval of an unmatched transaction requires a reason.
- Each approved booking receives a unique QR token. The database allows one recorded scan for each token.
- SMTP is optional. Without configuration, ticket status and QR remain in the app and email status is `not-configured`.
- Sessions live in process memory and are cleared when the server restarts. Use HTTPS and a persistent session store before external deployment.

## Evidence and boundaries

`npm test` runs an integration flow against a fresh temporary database and removes its files afterward. It covers role protection, proof storage, buyer ticket access, CSV match, admin review, QR issue, counter sales, settlement and valid/duplicate/invalid scans.

Do not claim live email delivery, a public deployment, or team Git contribution history unless the group has independently verified and captured that evidence. The project supports CSV bank exports; PDF bank statements must first be exported to CSV. CampusPass records payment proof and references but does not process payments. The sample event dates and organizer details are demonstration data.

## Q&A prompts

- Why does the server calculate price and inventory instead of trusting the browser?
- What does the buyer access token protect, and where is it stored?
- How does the app handle a transaction ID that fails to match the imported amount?
- How does the unique scan constraint prevent duplicate entry?
- What operational changes are needed for public deployment?
- Which group member implemented each area, and where is that reflected in real contribution evidence?
