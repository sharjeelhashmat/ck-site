# Copy and claim changes needing owner approval (vs the live site, 2026-09-20)

Rule: claims are the owner's. Nothing below goes public until the owner sets the Notion card to "Approved". Everything not listed here is carried over verbatim.

## A. Decisions already made by the owner (applied)
1. Title is "Property Consultant" only (renamed 2026-10-10, Brand v3.0). Removed "& Investment Advisor" from: home title, About subtitle, About meta description, JSON-LD `jobTitle`.
2. Public email is `hello@sharjeelhashmat.com` (footer, form error text). Gmail removed.
3. Footer/About regulatory line now reads `BRN <number>` (was "RERA ORN pending"). Builds that go public refuse to run without a BRN.

## B. New or changed wording: APPROVED as written by the owner 2026-09-21
| Where | Change |
|---|---|
| Home, Property Brief card | Added: "My method is set out on the investment approach page." |
| Invest intro | Added: "See how I work through them." (link) |
| About, How I work | Added link text: "The approach in full." |
| NEW `/investment-approach` | Page linked from 6 approved reply templates (they point to `/investment-approach`; it did not exist). Every sentence is reused from the live Home, About and Invest pages. |
| Forms | Email is now required (Worker needs it; the old form accepted phone-only). Added a required consent checkbox: "I agree that Sharjeel Hashmat may contact me about my enquiry using the details above." and an optional one: "Send me the occasional market note. I can unsubscribe at any time." Removed the "Verify via WhatsApp" link. Budget, timeline and funding are dropdowns matching the Worker's bands. |
| Privacy §2 | Fields listed now include email, country, budget range; mentions the Turnstile bot check. |
| Privacy §4 | Added: enquiries are sorted by fixed rules to pick the automated acknowledgement and alert speed; follow-up is written by the owner. (Needed because scoring is automated processing.) |
| Privacy §5 | Firebase paragraph replaced: Cloudflare (Workers, D1, Turnstile), Resend (email delivery), Zoho Mail (mailbox); data may be held outside the UAE including Europe. |
| Privacy §7 | Removed the Firestore/Storage rules reference; now "security features of the infrastructure described above". |
| Privacy date | "Last updated: 20 September 2026". Terms date now 21 September 2026 (see section F). |

## C. Previously unsupported claims: DECIDED 2026-09-21 (owner delegated the call; applied)
1. "A structured report on every listed property, see one on any property page" now reads "A structured report on every property I recommend." (Home, /investment-approach). No listings exist, so nothing implies a viewable report.
2. The trademark symbol is removed everywhere ("Sharjeel Property Brief"). No registration is known. Re-add only if the owner registers or holds the mark.
3. About: "Emirates NBD in Abu Dhabi" and the Track record placeholder kept. Owner's own facts; the placeholder is honest.
4. Terms §10 keeps "the Compass Key name, mark" (ownership wording unchanged apart from the removed symbol).

## D. Brokerage and regulatory consistency: DECIDED 2026-09-21 (applied)
Update 2026-10-10 (owner): the owner is no longer associated with the previous agency, and the new agency is to be confirmed by the owner. Until then the site names no agency and shows no BRN line: "Working with <agency> · BRN <number>" (footer, About, FAQ, print footer, Briefs) renders only when both `SITE.brokerage` (in `src/lib/site.ts`, now empty) and the BRN are set, and Privacy §1 mentions the agency and BRN only in that case. The Worker `AFFILIATION` is empty too, which keeps outbound email blocked. Setting the agency is a one-line edit once confirmed.
Open items (not blockers for staging, blockers for public release):
- BRN is not yet available. The public build refuses to run without `PUBLIC_BRN` (kept on purpose). The site cannot go public and indexable until the BRN exists.
- Naming a brokerage in marketing normally needs that brokerage's approval. Get the agency's OK (agency to be confirmed by the owner) before going public. [Likely] Not legal advice.
- Privacy does not say enquiries may be shared with the brokerage. If they are, Privacy needs one more sentence; the owner should confirm the practice first.

## E. SEO mechanics applied without approval (allowed: sitemap and schema mechanics)
`/new-launches` and `/insights` (empty states) and the 8 area pages (one overview sentence, rest "Ask Sharjeel") are `noindex` and left out of the sitemap until they carry real content. Live they are indexable thin pages.

## F. Investment Intelligence System v1.0: wording APPROVED by the owner on 2026-09-21 ("approve F")
Design and this wording are approved. Nothing here is live: staging is noindex and there are no opportunities or articles yet.
| Where | Wording | Why it is here |
|---|---|---|
| Terms §4 | "BUY / CONSIDER / PASS" became "BUY / WATCH / PASS"; Terms date is now 21 September 2026 | Decision 1 changed the label; Terms named the old one. This is legal wording, so it needs your explicit OK. |
| `/opportunities` (empty state) | "An opportunity appears here only when every figure in it has a named source and a verification date." and "No opportunity has passed verification yet. In the meantime, see how I assess a property, or ask me directly." | New page. Noindex and out of the sitemap until the first opportunity is published. Not linked from the navigation. |
| Property Brief footer | "This Brief is a personal, professional opinion at a point in time. It is not financial, tax or legal advice, and not a guarantee of actual performance. Figures are as sourced above on the dates shown." | Adapted from Terms §2, §4 and the ROI calculator disclaimer. |
| Insights article footer | "General information, not financial, tax or legal advice." | Same source. |
| Stale banner (articles) | "This article is past its review date and is being re-checked. Treat the figures as historical until it is updated." | Shown automatically when a review date passes. |
| Methodology on the public pages | Home, About, Invest and Investment Approach now describe the seven factors (Location, Entry, Fundamentals, Yield, Supply, Liquidity, Risk), taken from the same list the Brief uses. Owner instruction 2026-09-21: "Make it 7". | Replaces the six-factor copy carried over from the live site. The Entry description now mentions the payment plan, since Payment Structure is no longer a separate factor. |

Open items unchanged from D: BRN, the agency (to be confirmed by the owner) and its OK to be named, whether enquiries are shared with the brokerage.

## G. Investor profile, step 2: wording APPROVED by the owner on 2026-09-21
Worker route deployed (deploy-worker run #9, 114 of 114 tests). The switch is ON in the site source; the wording below is live on staging after the next approved deploy.
| Where | Wording | Why it is here |
|---|---|---|
| Privacy §2 (added line, appears only when the switch is on; Privacy date then becomes 21 September 2026) | "If you choose to complete the optional investor profile, I also collect your investment objective, preferred property type, preferred areas, risk tolerance and intended holding period. It is stored with your enquiry, used only to match properties to you, and is never published or sent to social media or advertising tools." | The design requires one added line before step 2 goes live. Says nothing about sharing with the brokerage; that question is still open. |
| After an enquiry (buy, invest, abroad) | "Optional: answer five short questions so I can match properties to you." | The link to `/investor-profile`. |
| `/investor-profile` page | "Help me match the right property." / "Five short questions. They tell me what would suit you, so a recommendation fits you and not just a budget. You can skip this and I will still reply to your enquiry." / "Stored with your enquiry and used only to match properties to you." | New page. Noindex, not in the sitemap, not in navigation. |
| Risk tolerance options | "Low: protect the capital" / "Moderate: some ups and downs" / "High: accept risk of loss" | Plain-language labels for the three values. |

## H. Unsubscribe reason disclosure: PROPOSED, pending owner approval (added by PR #9)
Not yet approved. PR #9 added this sentence to the Privacy page text without logging it here first; this entry records it for the owner's decision.
| Where | Wording | Why it is here |
|---|---|---|
| Privacy §2 ("What I collect", own paragraph after the investor-profile line; always shown, not behind a switch) | "If you unsubscribe from the newsletter, you may optionally tell us why. If you do, we store that reason against your subscriber record to help us improve the newsletter; it is never shared externally." | Legal/privacy wording, so it needs your explicit OK. It was added to the Privacy page text in PR #9 without first being logged here. |

Open items (left for the owner to decide separately):
- The Privacy "last updated" date was not changed by PR #9.
- The Privacy page still does not mention newsletter sign-up itself, only this unsubscribe detail.

## I. Privacy newsletter and analytics disclosures: PROPOSED 27 September 2026, pending owner approval in the PR
Owner compliance check, 27 September 2026. Privacy date becomes 27 September 2026 (it now moves whenever the published text changes). Section H's sentence is kept, reworded from "us/we" to "me/I".
| Where | Wording | Why it is here |
|---|---|---|
| Privacy section 2 (new line) | "If you subscribe to the newsletter, I collect your email address, the date you subscribed and the page you subscribed from." | The policy did not mention newsletter sign-up itself (open item under H). |
| Privacy section 2 (Section H line, reworded) | "If you unsubscribe from the newsletter, you may optionally tell me why. If you do, I store that reason against your subscriber record to help me improve the newsletter; it is never shared externally." | First person, to match the rest of the policy. |
| Privacy section 4 (new line) | "If you subscribe to the newsletter, I use your email address only to send you a welcome email and the newsletter itself, until you unsubscribe. Every newsletter email includes an unsubscribe link. When you unsubscribe, I record that and add a coded (hashed) copy of your email address to a suppression list, so that no further newsletter emails are sent to you." | Describes the purpose and the suppression list the worker actually keeps. |
| Privacy section 5 | "Enquiry data and newsletter subscriber records are stored using Cloudflare ..." and "Emails to you (the acknowledgement described above, and the newsletter if you subscribe) are delivered through Resend ..." | Resend is the only sending service. Brevo is retired (its DNS records were not carried to Cloudflare) and is not named. |
| Privacy section 5 (analytics, switches with the build) | Token not set: "No separate analytics or advertising cookies are currently in use on this site." Token set: "I use Cloudflare Web Analytics to count visits to this site. It does not use cookies and does not build a profile of you; Cloudflare processes basic technical data (such as the page visited, the referring page and the browser type) as a data processor on my behalf. No advertising cookies are used on this site." | Keeps the policy true before and after CF_ANALYTICS_TOKEN is set. |

## J. ORN and BRN split: PROPOSED 26 October 2026, pending owner approval in the PR (COPY HOLD)
In Dubai the agency holds the ORN (RERA Office Registration Number) and the broker holds the BRN (the number on the RERA broker card). The line now carries both, and the separate "RERA card" line is removed because the BRN is the card number. Every value still ships empty, so nothing changes on any page or email today; the line appears only once `agencyName`, `agencyOrn` and `brokerBrn` are all set in `src/lib/golive.ts`.
| Where | Before | After |
|---|---|---|
| Footer | "Working with <agency> · BRN <agency number> · RERA card <card> · UAE Media Council advertiser permit <n>" | "Working with <agency> · ORN <orn> · BRN <brn> · UAE Media Council advertiser permit <n>" |
| About, FAQ, print header, Briefs | "Working with <agency> · BRN <agency number>" (About adds " · RERA card <card>") | "Working with <agency> · ORN <orn> · BRN <brn>" |
| JSON-LD | RealEstateAgent identifier "BRN" = agency number; Person identifier "RERA card" | RealEstateAgent identifier "ORN" = agency ORN; Person identifier "BRN" = broker BRN |
| Launch cards (/new-launches) | "<agency> · BRN <n>" | "<agency> · ORN <n>" |
| Email affiliation line (replies, newsletter welcome) | "<agency> · BRN <n>" | "<agency> · ORN <orn> · BRN <brn>" |

A public build now also requires the broker's BRN (`brokerBrn`), as Dubai advertising shows both numbers. The Privacy sentence in `src/lib/legal.ts` is unchanged (lawyer hold).

## K. Privacy: employment wording and retention periods: APPROVED by the owner 1 January 2027
The owner approved these two corrections before the lawyer's review, as a one-time exception to the lawyer-first rule. Every other change to the Privacy and Terms text still waits for the lawyer. Privacy date becomes 1 January 2027.
| Where | Before | After |
|---|---|---|
| Privacy section 1 | "Sharjeel Hashmat, a freelance property consultant" | "Sharjeel Hashmat, a property consultant" |
| Privacy section 6 | No periods: "for as long as reasonably necessary" | Enquiries 24 months (investor profiles too, named only when that form is switched on); spam, test and duplicate enquiries 30 days; event log 12 months; unsubscribe comments 180 days; an unsubscribed address is replaced by its hash after 24 months (Rules 8d v5.1, as `worker/src/retention.ts` applies them). The old sentence now covers only other enquiry data, such as Meta lead form details and correspondence. |

`PRIVACY_RETENTION_REQUIRED` in `site/scripts/readiness.mjs` is now true, so a build that loses a period fails.
