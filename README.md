# CTM Quotes & Customers

Quoting, customers, calendar, invoices and lead tracking for CTM Exterior Cleaning.
It's a single static page (`index.html`) with data stored in Supabase.

## Files

- `index.html`: the whole app
- `config.js`: your Supabase project URL and anon key
- `supabase/schema.sql`: database table and privacy rules (run once)
- `supabase/functions/meta-leads/`: receives Facebook/Instagram lead ads and saves them as customers
- `supabase/lead-bot.sql`, `supabase/functions/lead-bot/`, `supabase/functions/_shared/bot.ts`, `photos.html`: the lead bot (instant texts to new leads, missed-call text-back)
- `manifest.webmanifest`, `icon*.png`, `icon.svg`: let you add the app to your phone's home screen

## One-time setup

1. **Supabase**: create a project. In **SQL Editor**, paste in `supabase/schema.sql` and run it.
   Under **Authentication → URL Configuration**, set the Site URL to your Netlify address.
2. **config.js**: fill in the Project URL and anon public key from **Project Settings → API**.
3. **Netlify**: **Add new site → Import from GitHub**, then pick this repo. There's no build command, and the publish directory is the repo root.
4. Open the site, choose **Create your account**, and confirm your email.
   Then in Supabase, under **Authentication → Sign In / Providers**, turn off **Allow new users to sign up** so nobody else can register.
5. To bring across data from the Claude version: in the old app, go to **Business → Download full backup**. In the new site, go to **Business → Restore from backup**.

## Meta leads (optional)

Deploy the function with the Supabase CLI:

```
supabase functions deploy meta-leads --no-verify-jwt
supabase secrets set OWNER_USER_ID=<your user id from Authentication → Users> LEADS_SECRET=<any long random text>
```

Then either:
- **Make or Zapier**: POST each lead's fields as JSON to
  `https://<project>.supabase.co/functions/v1/meta-leads?key=<LEADS_SECRET>`.
  Use the field names `full_name`, `phone_number`, `email`, `street_address`, `post_code`, `service`.
- **Meta webhook (direct)**: in a Meta developer app, subscribe the Page to the `leadgen` webhook, using the function URL and a verify token.
  Then also set `META_VERIFY_TOKEN`, `META_APP_SECRET` and `META_PAGE_TOKEN` (a Page token with `leads_retrieval`).

## Lead bot (optional)

Every new lead gets a text within a minute, day or night, from an assistant that asks the qualifying questions
(what needs doing, address, property size, photos, anything awkward, when suits) and then hands the lead to you
with a summary. It never gives prices or booking dates. It replies to:

- Facebook/Instagram ad leads (through `meta-leads`) and your website form,
- texts to your business number,
- missed calls: the business number rings your mobile, and if you don't answer, the caller gets a text.
  Your own mobile can divert unanswered calls to the business number, so those are caught too.

You read and answer every conversation in the app's **Chats** tab. Replying there takes over from the bot until you
hand it back. **Pause the bot** turns it off completely (or text PAUSE / RESUME to the business number from your mobile).
The bot texts your mobile when it hands a lead over, and, while "Copy every bot text to my mobile" is on, after every
text it sends. Customers can't send pictures by text to a UK number, so the bot sends them a link to a photo page.

### What you need

1. **An Anthropic API account** for the bot's brain (Claude). At [platform.claude.com](https://platform.claude.com), sign up
   with the business email, add a payment card under **Billing** and buy some credit (£20 lasts a long time at
   15p to 30p per lead). Set a monthly spend limit there too. Then go to **API keys → Create key**, name it "CTM bot" and
   keep the key somewhere safe for step 3. Don't paste it into chats or emails.
2. **A Twilio account and UK mobile number.** At [twilio.com](https://www.twilio.com/try-twilio), sign up, then
   **Upgrade** the account and add a card (trial accounts can only text numbers you've verified).
   UK numbers need a regulatory bundle: **Phone Numbers → Regulatory Compliance → Bundles → Create**, choose
   United Kingdom, Mobile, Business, and add the business address and the documents it asks for. Approval can take
   a few days. Then **Phone Numbers → Buy a number**, country United Kingdom, type Mobile, with SMS and Voice ticked.
   From the Console home page, note the **Account SID** and **Auth Token**.
3. **Set up Supabase** (the same place the lead feed runs):
   - In **SQL Editor**, paste in `supabase/lead-bot.sql` and run it.
   - In a terminal, in this repo:
     ```
     supabase functions deploy lead-bot --no-verify-jwt
     supabase functions deploy meta-leads --no-verify-jwt
     supabase secrets set TWILIO_ACCOUNT_SID=<Account SID> TWILIO_AUTH_TOKEN=<Auth Token> TWILIO_NUMBER=<the new number, e.g. +447...> ANTHROPIC_API_KEY=<the key from step 1>
     ```
     (`OWNER_USER_ID` is already set if you use the lead feed. If not, set it too: it's your user id from **Authentication → Users**.)
4. **Point the Twilio number at the bot.** In Twilio, **Phone Numbers → Manage → Active numbers**, open the number and set:
   - **Voice → A call comes in**: Webhook, `https://<project>.supabase.co/functions/v1/lead-bot/voice`, HTTP POST
   - **Messaging → A message comes in**: Webhook, `https://<project>.supabase.co/functions/v1/lead-bot/sms`, HTTP POST

   Click **Save**.
5. **Turn it on in the app.** Open **Chats**, fill in **Your mobile** under Bot settings, tap **Save settings**, then **Turn the bot on**.
   Opening the app's site once is what tells the bot your web address for links, so do this from the live site, not a test copy.
6. **Divert your mobile's unanswered calls** to the business number. On most UK networks, dial
   `**61*<business number>*11*20#` and press call (20 is how many seconds it rings first). `##61#` turns it off.
   Check with your network whether diverted calls are charged.
7. **Test it**: from another phone, text the business number; call it and let it ring out; and submit a test lead.
   Each one should appear in **Chats** within a minute.

For the first week, leave **Copy every bot text to my mobile** on so you see every reply, then turn it off.

### Website form

Point your website's enquiry form at `https://<project>.supabase.co/functions/v1/lead-bot/form` (POST, as a normal form
or JSON). Field names: `name`, `phone`, `email`, `address`, `postcode`, `service`, `message`. Add a hidden `redirect`
field with your thank-you page's address to send people there afterwards. Add an empty, hidden field called `website`
too: spam bots fill it in and get ignored.

### Costs

Twilio: about £2 a month for the number, about 4p per text sent and under 1p per text received, plus call minutes
when calls are forwarded to your mobile. Claude: about 15p to 30p per conversation. The bot keeps texts short and
avoids characters that would double the cost of a text.

## FreeAgent (optional)

Invoices can be created in FreeAgent automatically, with the customer added as a FreeAgent contact (an existing contact with the same email or name is reused).
FreeAgent numbers each invoice in its own sequence, and the app switches the invoice to that number.
The app also checks FreeAgent for payments it has matched from your bank and marks those invoices paid.

The connection runs in a Netlify function (`netlify/functions/freeagent.mjs`), which deploys with the site.

1. At [dev.freeagent.com](https://dev.freeagent.com), sign in and create an app.
   Set its **OAuth redirect URI** to `https://<your-site>/api/freeagent`.
2. In Netlify, under **Site configuration → Environment variables**, add `FREEAGENT_CLIENT_ID` (the app's OAuth identifier) and `FREEAGENT_CLIENT_SECRET` (its OAuth secret).
   Then redeploy (**Deploys → Trigger deploy**).
3. In the app, go to **Business → FreeAgent → Connect FreeAgent** and approve access.

Set `FREEAGENT_SANDBOX=true` as well to try it against a FreeAgent sandbox account first.

## Lead tracker sync (optional)

Keeps your Google Sheet lead tracker up to date from the app. Every hour it adds new Facebook/Instagram ad leads
(from 17 Nov 2026 on, skipping window cleaning ones) to the Gutters tab. Then, for each booked job, it finds the matching lead
(by phone number, then by exact name) and fills in **Booked?** = Yes, **Job value (£)** and **Job date**.
It only writes into empty cells, and it skips any lead you've marked "No" yourself.
It uses the first job booked on or after the date the lead enquired.

1. **Make the tracker a Google Sheet.** In Google Drive, open the tracker and choose **File → Save as Google Sheets**.
   Use the new Google Sheet from now on.
2. **Create your key.** In Supabase, open **SQL Editor**, paste in `supabase/tracker-feed.sql` and run it.
   Copy the long key it shows at the bottom.
3. **Add the script.** In the Google Sheet, choose **Extensions → Apps Script**. Delete what's there, paste in
   `tracker-sync/Code.gs`, and put your key between the quotes on the `TRACKER_KEY` line. Click **Save**.
4. **Turn it on.** Reload the sheet. A **Lead tracker** menu appears. Choose **Turn on hourly updates** and allow access when Google asks.

Use **Lead tracker → Update from the app now** to update it straight away. Cells it fills in have a small note saying so,
and cell A5 on the Gutters tab shows when it last checked.
It fills the Gutters tab; to include another tab, add its name to `TABS` at the top of the script.

### Ad spend from Meta (optional)

The same script can also fill in **Total ad spend** (J9) and each month's **Ad spend** in the month-by-month table, straight from Meta, every hour.
It counts spend on gutter campaigns (names containing "Gutter") in the "CTM Exterior Cleaning" ad account from 1 Oct 2026, when PS Results took over. Window cleaning ads are left out. To change which campaigns count,
set `CAMPAIGN_NAME_CONTAINS` ('' counts all). It needs a Meta access token with `ads_read` from a system user in your
Business portfolio, pasted into `META_TOKEN`. If Meta can't be reached, leads and bookings still update and A5 says why.
