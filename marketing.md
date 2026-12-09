# Ceseelia marketing log

The one place for ads, the Facebook page and ceseelia.com's results. Read it before any marketing
work; add a dated line after every change or results check. Site setup and deploy: the readme in
`~/Documents/CodeCommit/ceseelia-v1` (not a git repo).

## Next steps
- [x] M1. **Phone sign-up test (owner):** _passed 2026-12-06 23:51: the test account was saved as
      `facebook / paid / calgary`. Another test account that night (23:35) was saved with no campaign;
      how it was opened isn't known. Test accounts still to delete (owner), or they count in the results._
- [x] M2. **Ad approved:** _passed review 2026-12-07 (status Scheduled); start time then moved up._
- [x] M3. **Facebook page (owner):** cover, description, website link, button, posts 1–3 _(posted by
      2026-12-09)_.
- [ ] M3b. **Page posts, batch 2 (owner):** the 7 in `posts/` (see Files), one a day or every other day.
- [ ] M4. **First results check (owner sends a screenshot, Dec 10 or 11).** No edits before then.
- [ ] M5. **Final results (Dec 21),** then decide: Edmonton with the same setup, or a new message.
- [ ] M6. **Hanadi's store as real proof** on ceseelia.com and in ads, with her OK (≈ Dec 13).
- [ ] M7. **GA4 (owner):** mark `sign_up_click` as a key event once it's listed.
- [ ] M7b. **Lloydminster: no paid ad for now (owner, 2026-12-09).** Direct messages and in person
      instead (`outreach` link). Reconsider at M5 (Dec 21) once Calgary shows whether the sign-up converts.
      If it runs later: its own `utm_campaign=lloydminster`, and images without "GST 5%" and the
      "Made in Alberta" badge (half the city is in Saskatchewan).
- [ ] M8. **Meta advertiser verification (owner):** optional for now; the name and location become
      public in the Ad Library.

## Results
Sign-ups, stores and paying come from Admin › Overview (real numbers, no cookies needed). Meta and
GA4 miss some visitors (opt-outs, ad blockers, and outside the US/Canada anyone who doesn't accept).

| Checked | Campaign | Spent | Landing page views | Cost per view | Link CTR | Sign-ups | Stores | Paying |
|---|---|---|---|---|---|---|---|---|
| | calgary | | | | | | | |

**How to read them** (rough guesses, set before any data; replace with real numbers):
- For $210: 100–200 visits, 3–8 sign-ups, 0–1 paying store.
- Link CTR under 1%: change the image or the first line.
- About 100 visits and no sign-ups: pause it, fix the page or the sign-up.
- Over $3 a view after the first days: try Meta's broader audience, still Calgary only.
- 3 or more sign-ups: it works; run the next city.

## Campaigns
### 1. Calgary, 2026-12-07 to 12-21
- **Names:** campaign `Ceseelia - Calgary - Dec 2026`, ad set `Calgary 25km - makers`, ad
  `DMs arent a checkout`.
- **Budget:** C$15 a day (ad set budget), from Dec 7 07:00 MST (moved up from 23:59 by the owner).
  Ends Dec 21: 23:59 MST when last seen (≈ C$225), or 07:00 if the owner changed it (C$210). Plus any
  GST. Meta's MST is an hour behind the owner's clock.
- **Goal:** Traffic → Website → landing page views, highest volume.
- **Audience:** Calgary + 25 **miles**, ages 22–55, all genders; interests Etsy, Handicraft, Small
  business. Estimated 687,000–808,000 people.
- **Placements:** Facebook and Instagram only (feeds, stories/reels, search); no in-stream.
- **Off on purpose:** Advantage+ audience and placements, people outside Calgary, 5% spend on
  excluded placements, creative enhancements, multi-advertiser ads. That's why Meta's campaign
  score is 41; it counts accepted suggestions, not ad quality.
- **Link:** `https://ceseelia.com/?utm_source=facebook&utm_medium=paid&utm_campaign=calgary`
- **Headline / button:** Build your online store free / Sign up
- **Text:**
  > Calgary makers: how many sales have you lost to "nvm"? 😅
  >
  > Give your customers a real checkout. Build your store tonight, get paid straight to your Stripe
  > account, and have sales tax calculated for you.
  >
  > Free to build. From $25/month, billed when you go live.

## Decisions
- **Message:** the problem (selling in DMs), not a feature list: "Your DMs aren't a checkout. This is."
- **Price line:** "From $25/mo, billed when you go live" (owner, 2026-12-06; Claude had pointed out
  that plans are billed yearly, $300 up front). Watch for people leaving at the payment step and
  for price questions; `reply-how-much-is-it.txt` gives the full price with the per-order fee.
- **Start now, not after Christmas** (owner, 2026-12-07). Clicks may cost more until then.
- **Cities:** one at a time, changing only the city, so they can be compared. Calgary, then
  Edmonton. Lloydminster in person (too small for ads). US later, with its own tax and prices.
- **Claims:** tax is "calculated", never "done for you" (merchants register and file). No income
  promises. Demo numbers are labelled as demo.

- **Tracking on by default** (owner, 2026-12-07) in the US and Canada outside Quebec, with a notice and
  Opt out. Accept first in Quebec, the EU, the UK and everywhere else, or if the location is
  unknown. Details: the site's readme. Not reviewed by a lawyer; California is the main risk (pixel
  lawsuits) if US ads start.

## Link tags
Always tag links, or the sign-up shows as "No campaign". Lowercase, one `utm_campaign` each.

| Where | Tags |
|---|---|
| Paid Facebook/Instagram ad | `utm_source=facebook&utm_medium=paid&utm_campaign=<city>` |
| Facebook page and its posts | `utm_source=facebook&utm_campaign=page` |
| Direct messages to merchants (owner, 2026-12-09) | `utm_source=facebook&utm_medium=dm&utm_campaign=outreach` |

## Files (`~/Documents/ceseelia_ads`, on the owner's computer only, not in git)
- Ad images: `feed-4x5`, `square-1x1`, `story-9x16`, `wide-191x1` (.png). Campaign 1 uses the last three.
- `page/`: cover, description, website link, price reply. Posts 1–3 were deleted once posted.
- `posts/NN-name/`: `image.png` + `post.txt` per post. Batch 2 (2026-12-09): gift cards, custom
  orders, holiday rush, sales tax, pickup or delivery, how it works, tag a maker. Images from
  `source/posts/make.py` (`python3 make.py [name]`; captions are only written if missing).
- `source/`: the HTML for each image; `bash render.sh <name> <width> <height>` makes the PNG.
- Outside Alberta, change "GST 5%" and the "Made in Alberta" badge.

## Ideas, after the first results
- A short video version of the ad.
- "New year, new store" for January.
- A corrected version of the owner's first ad ("Sell online") to compare against this one.

## Log
- **2026-12-06:** support@ceseelia.com, Search Console, GA4 + Meta Pixel behind the cookie banner
  (Z3), sign-up source in prod (Z3b), link from primefaya.com, dashboard screenshots on the home
  page, Facebook link in the footer.
- **2026-12-07:** campaign 1 published (in review); Facebook page cover, description and three
  posts made.
- **2026-12-07:** tracking on by default in the US and Canada outside Quebec; Privacy Policy updated in
  prod first. The owner is telling the current merchants personally.
- **2026-12-07:** campaign 1 approved; start moved to 07:00 MST the same day.
- **2026-12-09:** posts 1–3 posted (files deleted); batch 2 of seven page posts made in `posts/`.
- **2026-12-09:** 9 Meta Leads (sign-up clicks) but no sign-up and no attempt in Cognito since the ad began. In prod the same day: Admin › Users counts **Form opened** per campaign (from now on, once per tab), and sign-up is shorter: names, no confirm password, Continue with Google (hidden inside Facebook / Instagram's browser, where Google refuses, with an "open in your browser" tip). Compare form views with sign-ups at the Dec 10–11 check.
- **2026-12-09:** Microsoft Clarity on ceseelia.com (project `zq9y6t94j1`, masking Strict), same consent rules as GA4 and the Pixel; never the app or stores. Order: Privacy Policy in prod → email "A small update to Ceseelia's Privacy Policy" sent by Claude to all 3 prod users (team included; `node/scripts/policy-email/`) → Clarity switched on. Email signature banner: `ceseelia.com/assets/img/email-signature.png` ("Do it your way.").
- **2026-12-09:** Sign-up steps in prod (Admin › Users › Sign-up steps): form opened, started typing, tapped Sign up, saw an error, code sent, code confirmed, tapped Google, per campaign, once per tab. Steps count from this release; use them in the Dec 10–11 ad check.
- **2026-12-09:** Admin › Users › Sign-up steps has a **Reset counts** button (clears Form opened and the steps only; sign-ups, stores and paying are real accounts and stay). The tables show "since <last reset>". Reset once before reading the Calgary ad results, after any testing.
- **2026-12-09:** a C$3/day Lloydminster campaign considered and **held** (owner): Calgary has 9 Meta Leads and no sign-up yet, so the sign-up comes first; the area is small for a paid audience; one city at a time. Lloydminster by direct message (`merchant-dm.txt` in `~/Documents/ceseelia_ads/outreach/`) and in person. Found while checking: Lloydminster's Saskatchewan side (S9V) pays GST only, no PST; the platform's tax is being fixed (W.9 in progress.md).
