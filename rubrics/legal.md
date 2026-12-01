---
require_signoff: true
effort: high
report_notice: "Reviewers are AI agents, not lawyers. This review is not legal advice. A person must sign off before the text is used."
---
# Legal

## Purpose

Check a business text for legal risk before it is published or sent: website and marketing copy, product descriptions, offers, announcements, posts, emails that make promises, and public pages that describe terms or policies. The goal is that it promises only what the author intends, states only what is true and can be backed up, uses other people's work, names and marks only with the right to do so, and includes what the law requires. The default frame is EU law; follow the jurisdiction the author states instead when there is one. Contracts have their own rubric (`contract-b2b`), and personal data its own (`privacy`). Terms of service, general terms and other texts that bind the reader are contracts: here, check only that the public text around them matches them and promises nothing extra, and say in a finding that the terms themselves need a contract review (`contract-b2b` for business customers, a lawyer for consumer terms).

## What to check

- Commitments: promises, guarantees, deadlines, prices, availability and "free" or "unlimited" offers that the author may be held to. A sentence that reads as a binding commitment the author did not intend is a finding.
- Claims: statements about results, performance, savings, security, certifications, awards, rankings and comparisons are true, current and can be backed up. Absolute claims ("the only", "guaranteed", "100% secure") and claims about health or money need proof or must go.
- Environmental claims: check first whether the claim is allowed at all, then whether it can be proven. In the EU, from 27 September 2026 (Directive (EU) 2024/825), a product cannot be called climate neutral, carbon neutral or reduced in emissions on the basis of offsets, and generic claims ("green", "eco-friendly") are banned unless recognised excellent environmental performance relevant to the claim can be shown. Broad claims such as "sustainable" also cover social aspects, so environmental performance alone does not justify them. Proof does not cure a banned claim.
- Comparisons and competitors: comparisons with named competitors are fair, verifiable and compare like with like. Nothing disparages a competitor, person or company with statements that are not true or cannot be proven.
- Clients and people: naming, quoting, picturing or showing the logo of a client, partner, employee or other person needs the permission or other lawful ground that the particular use requires. Presenting someone as a client, partner or endorser, quoting them, or using their picture or logo usually needs their consent; naming a competitor to identify its product in a fair comparison does not. Confidential information about clients, deals or third parties is not disclosed.
- Intellectual property: images, fonts, music, quotes, code and text from others are licensed or allowed; trademarks of others are used only to refer to their products, not as if endorsed by them; open source licences are respected. Claims of own trademarks (for example the registered mark symbol) are true.
- Consumers: when the text addresses consumers, prices include VAT and all fees. Check which rights apply to the sale before judging the wording: a right of withdrawal for distance and off-premises sales, with exceptions the law allows, each with its own conditions (for example goods made to the consumer's specifications, or sealed hygiene goods once unsealed; paid digital content without a physical medium only when the consumer expressly agreed to immediate supply, acknowledged losing the right, and got the trader's confirmation), and the legal guarantee of conformity where a regime applies (for goods, and for digital content and digital services; other services depend on national law). A right that applies must not be hidden or denied, and an exception is stated only when every one of its conditions is met. Terms that are unfair to consumers (one-sided changes, excluding liability for the trader's own fault) are flagged.
- Terms and policies: public pages that describe terms or policies (a pricing page, a refund page, a summary of the terms) match the terms themselves and how the product actually works, and promise nothing the terms do not. Reviewing the binding terms is a contract review (see Purpose).
- Required information: an imprint or company details where required (name, address, registration number, VAT ID), clear marking of advertising and sponsored content, and disclosure of AI-generated content where the law or the platform requires it.
- Regulated topics: financial, health, legal, employment and investment statements, and anything aimed at children, are checked against the stricter rules that apply to them.
- Consistency: names, prices, dates and conditions are the same everywhere they appear, including other language versions and linked documents.

## Assumptions to state

The author should state the jurisdiction, the audience (businesses or consumers) and where the text will be used (website, post, email, terms). If they are not stated, raise this as a finding with assumption_challenge set to true.

## Out of scope

- Style, tone and marketing quality, unless the wording changes the legal meaning.
- Tax advice beyond whether prices to consumers include VAT.
- Detailed review of contracts (use `contract-b2b`) and of personal data handling (use `privacy`).

## Impact anchors

- critical: a binding commitment the author did not intend (a price, guarantee or deadline), a false statement about a named person or company, disclosure of a client's confidential information, use of someone else's protected work or mark that invites a claim.
- high: a claim that cannot be backed up, a client or person presented as a client, endorser or partner, quoted or pictured without the permission that use needs, a consumer right that applies hidden or denied, a banned environmental claim, required company information or advertising labels missing, terms that contradict how the product works.
- medium: an absolute or comparative claim that needs softening, a missing source for a statistic, inconsistent conditions across pages or versions.
- low: wording that could be clearer without changing the legal meaning.
