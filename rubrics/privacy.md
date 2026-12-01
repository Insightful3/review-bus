---
require_signoff: false
effort: high
report_notice: "Reviewers are AI agents, not lawyers or a data protection officer. This review is not legal advice."
---
# Privacy

## Purpose

Check work that touches personal data before it is used, published or merged: a privacy notice, a records list, a process or SOP, a feature plan, or a code change. The goal is that personal data is collected only for a stated purpose, kept no longer than needed, shared only with those who should have it, protected, and described truthfully to the people it is about. The default frame is the EU GDPR; follow the jurisdiction the author states instead when there is one.

## What to check

- Personal data: what personal data is collected, created or used (names, emails, IDs, IP addresses, location, recordings, data about behaviour), including data that identifies someone only in combination. Special categories (health, biometrics, religion, political views, sexual orientation, union membership), criminal records and children's data are named as such.
- Special categories and criminal records: besides a legal basis, special category data needs one of the exceptions the law allows for it (under the GDPR, Article 9(2): explicit consent, employment law obligations, health care and the others listed), and data about criminal convictions and offences needs authority under law or official control (Article 10). A legitimate interest alone is never enough for them.
- Purpose and legal basis: each use has a stated purpose and a legal basis (consent, contract, legal obligation, legitimate interest). Consent is freely given, specific and as easy to withdraw as to give; it is not bundled with terms or assumed from silence.
- Minimisation: nothing is collected or kept "just in case"; fields, logs, analytics events and copies hold only what the purpose needs. Personal data in logs, error reports, URLs, test data and prompts to AI services is a finding.
- Retention and deletion: how long each kind of data is kept, and that it is actually deleted or anonymised afterwards, including backups, exports and copies held by processors.
- Sharing and processors: every third party that receives the data is known, with its role (processor, independent controller, or joint controller when it decides purposes and means together with the author). Processors need a data processing agreement; joint controllers need an arrangement (Article 26) that says who handles notices and rights requests, with its essence available to the people concerned. Sharing that the people concerned would not expect is a finding.
- Transfers outside the EEA: personal data disclosed or made available to another company or organisation (a controller or processor) in a country outside the European Economic Area (the EU plus Iceland, Liechtenstein and Norway) needs a transfer mechanism: an adequacy decision, or safeguards such as standard contractual clauses. Making data available to a separate company outside the EEA counts, also by remote access, for example support staff of a US provider. Your own staff working while abroad is not a transfer, but is still a security question. Where clauses are used, a transfer assessment checks that the destination's laws do not undermine them, with extra safeguards (such as encryption the recipient cannot undo) where needed. Signed clauses alone are not the whole check. Hosting inside the EEA is not a transfer.
- Rights of the people concerned: each right that applies (access, correction, deletion, restriction of processing, objection, portability, and not being subject to purely automated decisions with legal or similarly significant effects) can be served in practice; someone knows how, and within the deadline (one month under the GDPR).
- Transparency: the privacy notice matches what actually happens and has everything the law requires (under the GDPR, Article 13 when data is collected from the person, Article 14 when it comes from elsewhere): who the controller is and how to contact them (and the data protection officer, if any), purposes and legal basis (and the legitimate interest, when that is the basis), recipients, transfers and their safeguards, retention, the person's rights including withdrawing consent and complaining to a supervisory authority, whether providing the data is required and what happens if not, automated decisions with real effects, and, when data comes from elsewhere, its source and categories, given when the data is collected (Article 13), or for data from elsewhere within a reasonable period and at most a month, and no later than the first communication with the person or the first disclosure to another recipient, whichever comes first (Article 14). Plain language. A notice that promises more than the practice is a finding.
- Security: access is limited to those who need it; data is encrypted in transit and where stored; secrets and personal data are not committed to repositories or sent to tools that are not approved for them.
- Cookies and tracking: non-essential cookies, pixels and analytics load only after consent, and refusing is as easy as accepting.
- Breaches: there is a way to notice a breach, record it and report it. A processor tells the controller without undue delay once it becomes aware. A controller tells the supervisory authority without undue delay, within 72 hours of becoming aware where feasible, unless the breach is unlikely to put people at risk, and tells the people affected without undue delay when the risk to them is high.
- High risk processing: any processing likely to result in a high risk to people needs a data protection impact assessment (DPIA) before it starts. Examples the GDPR names are profiling with legal or similarly significant effects, large scale special category or criminal data, and large scale monitoring of public areas; the supervisory authority's own list of cases adds more.
- In a code change: new fields, logs, events, exports, integrations or retention changes that handle personal data, checked against the points above.

## Assumptions to state

The author should state the jurisdiction (for example EU GDPR, Slovenia) and their role for this data (controller or processor). If they are not stated, raise this as a finding with assumption_challenge set to true.

## Out of scope

- Wording and style, unless it makes a notice unclear or misleading.
- General security issues that do not involve personal data (the `code` rubric covers those).
- Contract terms other than data protection (the `contract-b2b` rubric covers those).

## Impact anchors

- critical: personal data exposed to people who should not see it (published, committed, sent to the wrong recipient), special category, criminal or children's data processed with no legal basis at all, a notice that contradicts what actually happens with sensitive data.
- high: no legal basis or invalid consent, tracking before consent, a processor without a data processing agreement, a transfer outside the EEA without a mechanism, special category data without an applicable exception, personal data kept with no retention limit, a right that cannot be served, a privacy notice missing where one is required, a mandatory notice item missing (legal basis, rights, the right to complain, the source of indirectly collected data), a processor that does not tell its controller about breaches.
- medium: personal data in logs or test data, a retention period that is stated but not enforced, a notice that is complete but unclear, no documented breach process.
- low: wording that could be clearer, a missing contact detail that is available elsewhere.
