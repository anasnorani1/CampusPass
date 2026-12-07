# CampusPass — Website Design & Prototyping

**CS313 Web Engineering · Assignment 2 · NUST**  
**Prototype:** [Run instructions](./README.md) · [Low fidelity wireframes](./wireframes.html)  
**Project:** Campus event discovery, booking, and verified entry

## 1. Project recap and refinements — 4 marks

CampusPass is a web platform for finding NUST society events, booking tickets, and verifying entry. The proposal identifies issues with paper tickets and payment screenshots being copied, buyers needing to travel to counters, and organizers lacking reliable sales and attendance records. The prototype connects event discovery, booking, payment review, ticket issue, counter sales, and one-time entry validation.

The prototype supports four journeys: students discover events and check ticket status; administrators review transaction references; marketing members record counter sales; gate staff validate ticket tokens. The primary journey is **Discover → Event details → Booking → Pending confirmation → My Tickets**. Payment is manual and no money is collected by the prototype. Event listings use sample NUST content.

## 2. Visual identity and design rationale — 4 marks

The visual direction combines a strong editorial grid with the energy of printed campus posters. Heavy black rules, oversized condensed headlines, and clear spacing establish hierarchy. The headline treatment uses black for **ALL** and signal red for **EVENTS**, giving the discovery page a focused accent. The FAQ repeats this treatment for consistency.

The palette uses deep black `#080808`, signal yellow `#FFE500`, and signal red `#F33224`, with warm off-white `#F7F7F3` as the page background. Yellow marks key actions and active filters. Red highlights event headings, event numbers, and selected poster artwork. Green is reserved for successful ticket and scan states; pale red is used for rejection states.

The homepage and event posters retain the warm red-to-orange gradient, white condensed event lettering, orbital linework, and yellow sun from the earlier design version. Typography uses **Anton** for display headlines and event titles, **Space Grotesk** for body copy and controls, and **IBM Plex Mono** for dates, references, and status labels. This gives the pages a consistent hierarchy while keeping operational details easy to scan.

## 3. Low fidelity wireframes — 8 marks

The grayscale wireframes show page structure and task flow before the visual styling was applied.

| Wireframe | Screenshot |
|---|---|
| Event discovery | ![Low fidelity event discovery wireframe](./screenshots/wireframe-discovery.png) |
| Event details and booking | ![Low fidelity booking wireframe](./screenshots/wireframe-booking.png) |
| Admin dashboard | ![Low fidelity admin wireframe](./screenshots/wireframe-admin.png) |

## 4. Clickable prototype — 6 marks

The responsive prototype demonstrates event search and filters, event details, booking fields, payment instructions, pending confirmation, and ticket status. Staff views demonstrate administrator review, marketing counter sales, and gate scanning with camera and manual token entry.

| Prototype screen | Screenshot |
|---|---|
| Homepage and original poster artwork | ![CampusPass homepage](./screenshots/prototype-home.png) |
| Event discovery with black and red headline | ![Event discovery](./screenshots/prototype-events.png) |
| FAQ typography and alignment | ![FAQ page](./screenshots/prototype-faq.png) |
| Event details and poster | ![Event detail page](./screenshots/prototype-detail.png) |
| Administrator review | ![Admin dashboard](./screenshots/prototype-admin.png) |
| Gate scanner | ![Gate scanner](./screenshots/prototype-scanner.png) |

Mobile captures show the responsive homepage, event list, and FAQ at a 500 px viewport width.

| Mobile screen | Screenshot |
|---|---|
| Homepage | ![Mobile homepage](./screenshots/prototype-home-mobile.png) |
| Event discovery | ![Mobile event discovery](./screenshots/prototype-events-mobile.png) |
| FAQ | ![Mobile FAQ](./screenshots/prototype-faq-mobile.png) |

The Express and SQLite prototype creates pending bookings, supports approval or rejection, generates QR images for approved ticket tokens, and records first scans so later scans are rejected. Camera access depends on browser permission and secure-context support; manual token entry is provided for local demonstration.

## 5. Documentation and tools — 3 marks

**Tools:** HTML, CSS Grid and Flexbox, JavaScript, Node.js, Express, SQLite, QR generation and browser camera scanning libraries, Microsoft Edge screenshots, and HTML/CSS wireframes. The Assignment 1 proposal informed the project recap and proposed role responsibilities; the Assignment 2 rubric informed the report sections.

**Prototype limitations:** Payment proof records the selected filename rather than securely uploading a file. The prototype does not provide authentication, email delivery, uploaded bank-record matching, or production event administration. It is a design and interaction demonstration, not a real payment or entry system.

## 6. Group member contributions

The names, IDs, and proposed responsibilities below come from the Assignment 1 proposal. Confirm the allocations reflect the group’s actual contributions before submission.

| Member | Student ID | Proposed responsibility |
|---|---:|---|
| Hanan Majeed | 519166 | Coordination, Node.js backend, database design, login, and role checks for admin, marketing, and gate staff. |
| Anas Norani | 501231 | HTML, CSS, and JavaScript frontend: event pages, purchase form, admin, marketing, and scanner screens. |
| Noor-ul-Saba | 511551 | QR generation, email sending, transaction matching, testing, and documentation. |

---

**Submission files:** [screenshots ZIP](./CampusPass_Screenshots.zip) · [complete Assignment 2 ZIP](./CampusPass_Assignment2.zip) · [prototype source](./public/index.html)
