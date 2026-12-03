# How to use this folder

1. Each morning, save one file named with that day's date, like `2026-10-23.md`.
2. Put one table in it, with the header row exactly as below, one row per lead.
3. That's all.

At 10:40 IST the PC loads that day's file (and any earlier file of the last 14 days that was never loaded, or was
changed after loading). At 10:45 you get the plan email; once you approve, each new lead's first email goes out between
9 and 11 am in their own time zone, within the next 24 hours. Follow-ups then go out by themselves, and anyone who
replies goes to AI Handles. What was added and what was left out (with the reason) is written next to the file as
`<date>.result.md`. Files whose name starts with `_` (like this one) are never read.

| First name | Email | Company | Brand | Model | Month | Variant | Country | Time zone |
|---|---|---|---|---|---|---|---|---|
| Jason | jason@example.com | Example Motors | BMW | iX3 | October | standard | United Kingdom | Europe/London |

(The example row above is never loaded: example.com addresses are refused.)

What goes in each column:

- **First name**: how the email greets them ("Hi Jason").
- **Email**: their own work email.
- **Company**: their company.
- **Brand** and **Model**: the car the email is about ("a thought on the iX3").
- **Month**: when the model launched or launches, like `October`.
- **Variant**, one of:
  - `standard`: the brand already launched the model
  - `upcoming`: the launch is still coming
  - `importer`: they launched the model in their country
  - `distributor`: they are bringing the brand to a country
- **Country**: always good to fill; needed for importer and distributor.
- **Time zone**: a name like `Europe/London` or `America/Los_Angeles`. Always fill it for countries with several time
  zones (United States, Canada, Australia, Brazil, Mexico, Russia, Indonesia); elsewhere, if it is empty, the country's
  main time zone is used.

You can add these columns too if you have them: **Full name**, **Title**, **Note** (a note only for us; it is
not put in the email).

Rules that keep a row from being refused:

- One person per company. A second person at the same company is left out.
- Plain words only in First name, Brand, Model, Month and Country: no dashes, no brackets, no links, no "N/A" or "TBD".
- Only the first table in the file is read, so keep any other notes as plain text, not as a second table.

Before anything is sent, every lead is checked again: emailed before (everyone in the five Gmail Sent folders), already
a lead, a blocked company by name or domain (the companies in the suppression table), a bounced or unsubscribed
address. Those are left out and listed with the reason.
