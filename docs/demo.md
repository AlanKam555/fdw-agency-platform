# Demo walkthrough

Harbourlight is fictional. Licence `00C0000` is not a real EA licence. The people, testimonials, and portraits in the seed are invented. Use the addresses below. Do not type a real passport number into the demo.

## Start

Docker:

```bash
NODE_ENV=development BCRYPT_COST=4 SEED_DEMO=true docker compose up --build
```

Local:

```bash
cp .env.example .env
npm run secrets:generate
```

Paste the printed values into `.env`, then:

```bash
npm install
npm run demo
npm run dev
```

Open http://localhost:3000. Password for every seeded account: `Harbourlight-Dev-1`.

Compose defaults to `NODE_ENV=production`. The command above sets `development` so Docker writes random secrets into a volume and the app loads them before `next start`. A production value skips that file and refuses missing or published secrets. The app, database, and MinIO ports are not published on `0.0.0.0`. The app is on `127.0.0.1:3000`. Postgres has no published port. A new registration with the console email driver appends the confirmation link to `private/dev-outbox.jsonl` inside the app container (`docker compose exec app cat private/dev-outbox.jsonl`). Seeded accounts are already confirmed. Public portraits appear only after a staff member approves them under Photo review. The seed does not include portrait files.

Staff and admin are not given a TOTP secret in the seed. The first sign-in starts a seven-day grace period and sends you to Security. Add the authenticator secret shown there to an app, confirm a code, and store the recovery codes. The desk keeps working until the grace period ends. Employer and helper accounts can skip that step.

| Email | You are |
| --- | --- |
| admin@harbourlight.example | Administrator |
| staff@harbourlight.example | Staff |
| employer@harbourlight.example | Employer |
| candidate@harbourlight.example | Helper |

## 1. Public site

1. Home. The hero names Harbourlight only because `AGENCY_NAME` is empty. Set that variable and restart to see another name.
2. Services, then a care page such as `/care/infant-care`.
3. Available helpers. Seed profiles that consented to a photo are listed and marked fictional.
4. Journal, FAQ, testimonials, privacy, and disclaimer.
5. Contact. Submit with an `@example` address. Staff will see it under Enquiries.

## 2. Helper

1. Open `/apply` in a private window.
2. Use an email you control on `example.com`, or the seeded `candidate@harbourlight.example` if you only want to see the acknowledgement.
3. The confirmation does not say whether the address was new. Sign in at `/login` and open `/candidate` to see the status when the account is yours. `/candidate/privacy` is where that helper withdraws photo, marketing, or AI consent and downloads a copy of their data. The download asks for the password again.

## 3. Employer

1. Sign in as `employer@harbourlight.example`.
2. Open Helpers, shortlist one fictional profile, and request an interview.
3. Household requirements are already seeded. Edit them if you want the next match to change. `/employer/privacy` withdraws marketing or AI consent and downloads a copy of the household file.

## 4. Staff

1. Sign out and sign in as `staff@harbourlight.example`.
2. Candidates. Open a profile. Status changes are one step at a time.
3. Matching. Run a ranking. The page shows the score breakdown and, separately, how much of the free text was used for the semantic score. Protected traits are not on the form. Revealing a passport or medical field, or opening a document, asks for a reason.
4. Change a weight or use the what-if controls, then compare two helpers. The fairness note is about nationality counts, not a ranking input. Outcome evidence on the same page is a suggestion. The saved weight boxes do not change until you save.
5. Approve a match, open the MOM pack, and download the PDF. The PDF says it is not a submission. Optional dates on the pack feed reminder due dates. Approve email on one reminder, or opt in a type under Reminders. The cron is a dry run until `REMINDERS_SEND=true`.
6. MOM rules lists every catalog value and its MOM link. Each row says it needs verification until an admin marks it. Holidays shows 2025–2027 and the 2027 gazette note.
7. Outcomes. Record a check-in or an ending for an approved match. Notes stay on that page. Matching then shows the evidence count. Weights are still not applied.
8. Marketing. Generate a draft. Approval stays inside the app. The compliance check refuses a draft that drops the licence line.

## 5. Admin

1. Sign in as `admin@harbourlight.example`.
2. Settings. Provider rows say yes or no. Keys are not on the page. The rate limiter reads `memory` unless you configured Redis or Upstash. Retention reads `dry run`.
3. Audit. Status changes, rankings, and reveals are listed. An admin also sees whether the hash chain checks out. Document numbers are not copied into the metadata. Settings shows whether zero-retention limiting and the staff-assignment gate are on. It still does not show keys.
4. Users. Create a staff account with a password you choose. Do not reuse the demo password on a shared server.

## Reset

`npm run db:seed` replaces the `@harbourlight.example` rows and loads the fictional set again. It does not delete addresses outside that domain. `docker compose down -v` deletes the Postgres volume.
