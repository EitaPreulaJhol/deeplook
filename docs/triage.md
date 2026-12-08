# Triage, reports and intelligence

Triage rules, risk score, cases, knowledge base, ATT&CK and external reputation.

[← Back to the README](../README.md)

## Triage rules

Analysts maintain, on the **Triage rules** screen (Detection folder), rules of the type "when the analysis
finds X, add the tags Y and raise the priority to Z". All that match apply; none removes a tag or lowers
the priority, and each one is recorded in the sample's history.

| Condition | Value | Applies from |
|---|---|---|
| Real type, disguised executable, macro, script or document with high risk, suspicious shortcut | real type (only that one) | arrival |
| Link domain, email sender, lookalike of the company domain | domain or address | arrival |
| YARA rule matched, antivirus detected | part of the name (optional) | end of the scan |
| **Digital signature does not match** (tampered or invalid; unreadable does not count) | — | arrival |
| **Packed executable** | packer, e.g. UPX (optional) | arrival |
| **Executable alert** | fragment of the alert (empty = any high alert) | arrival |
| **capa found the capability** | part of the name (`inject`) or namespace (`persistence`); empty = any risky capability | end of the function analysis |
| **ATT&CK technique (via capa)** | code, e.g. `T1055` (also applies to sub-techniques) | end of the function analysis |
| **Indicator in hidden string (FLOSS)** | domain or fragment (optional) | end of the function analysis |
| **Detect It Easy detected** | fragment, e.g. `Themida` (empty = any packer or protector) | end of the identification |

The rules also run again when an analyst requests **Analyze again** on the static analysis.

## Risk score

On the sample record, **for analysts only**, the **Pontuação de risco** section joins what the
analyses have already found into a score from 0 to 100, with the list of reasons and the weight of each.
It is a suggestion for triage: **the analyst still gives the verdict**, and nothing changes on the sample
by itself.

| Source | Reason | Weight |
|---|---|---|
| Antivirus | ClamAV detected | +60 |
| External reputation | malicious in some service · suspicious · clean | +60 · +25 · −10 |
| YARA | rule sets that matched | +35, plus 5 per set beyond the first (cap 50) |
| Script | high risk · medium | +35 · +15 |
| Document | high risk · contains macros · medium risk | +35 · +15 · +10 |
| Delivery format (OneNote, HTML, MSI) | hidden payload · suspicious embedded file | +35 · +15 |
| Lookalike domain | imitates a company domain | +35 |
| File type | executable or script disguised with another extension | +30 |
| Shortcut | `.lnk` with alerts | +25 |
| Executable | high alerts · medium | +12 each (cap 30) · +4 each (cap 12) |
| Signature | does not match · valid | +20 · −15 |
| Function analysis | groups of risky capa capabilities · indicators in obfuscated strings | +6 per group (cap 30) · +10 |
| Packing | packed or protected | +10 |
| Sigma (sandbox) | rules that matched the sample's processes: critical · high · medium | +40 · +30 · +15, plus 5 per extra rule (cap 50) |
| Emulation | high alerts · medium only | +25, plus 5 per extra alert (cap 35) · +10, plus 3 per extra (cap 16) |
| .NET | high alerts · medium only | +25, plus 5 per extra alert (cap 35) · +10, plus 3 per extra (cap 16) |
| Android | high alerts · medium only | +30, plus 5 per extra alert (cap 40) · +10, plus 3 per extra (cap 20) |
| Configuration | family configuration extracted · family recognized only by the CAPE rule | +60 · +35 |
| Exfiltration channels | channel with a credential · tunnel or webhook without a credential | +30, plus 5 per extra kind (cap 40) · +10 |
| LOLDrivers | malicious driver · vulnerable | +60 · +40 |
| LOLRMM | remote access tool delivered inside another file | +25 |
| System binaries | LOLBin abuse | +15, plus 5 per extra binary (cap 25) |

- **Suggestion:** from 70, *Malicious*; from 35 to 69, *Suspicious*; below that, none.
- **It never suggests "clean":** the score only adds evidence that the sample is bad. A low score means
  nothing was detected, not that the sample is safe, and the screen says so.
- **Each source has a cap**, so twenty alerts from the same analysis are not worth more than an antivirus
  and a YARA rule together. Reputation counts once, by the worst verdict.
- **Analyses still running** show in the notice, and the score updates by itself when they finish.
- The weights are fixed (`apps/api/src/lib/risk-score.ts`). To act on the same signals automatically
  (tags, priority), use the **triage rules** above.

---

## AI report draft (optional)

Off by default. With `LLM_PROVIDER`, the **new report** editor gets the **AI draft** button. It fills
in the summary, findings, IOCs, suggested verdict and ATT&CK techniques from what the analyses have
already said. A banner says the text was generated, and **nothing is saved or published on its
own**: the analyst reviews and saves.

- **`LLM_PROVIDER=anthropic`:** the Anthropic API through the official SDK, with `LLM_API_KEY`
  (accepts `_FILE`). The default model is `claude-opus-5-5`, with structured output (JSON Schema)
  and `medium` effort. On the models that accept it, the server-side fallback
  (`fallbacks: "default"`) is on, because text about malware sometimes trips the safety classifier.
- **`LLM_PROVIDER=openai`:** any server compatible with `/v1/chat/completions`, with `LLM_URL` (e.g.
  `http://ollama:11434/v1`) and `LLM_MODEL`. This is the path for anyone who wants nothing to leave
  the house.
- **What goes to the model:** only a JSON with what the analyses produced: the risk score reasons,
  YARA, capa and ATT&CK, the alerts (document, script, emulation, APK), family configuration, the
  sample's Sigma detections and the candidate IOCs. The file, memory, screenshots and other
  analysts' reports **never** go. **System status** shows the provider, the model and the
  destination.
- **Controls:**
  - techniques that do not exist in the bundled ATT&CK are dropped, and the screen says so;
  - there is a per-analyst limit (`LLM_DAILY_LIMIT`, default 30 in 24 h);
  - every request goes to the audit log with the model and the destination;
  - a refusal, a timeout or an off-format answer shows up with the reason.

## Cases

Analysts group samples from the same campaign into **cases** (`CASO-0001`), from the card
("More ▾ > Add to case…") or from the samples checked in the list. The case has a status,
an owner, its samples with their published reports and a timeline with comments. A sample can be in
several cases; a case is never left empty.

### Case STIX package

To take a whole case to another DeepLook, a TIP or a partner, and to bring theirs in:

- **Exportar > Pacote do caso (STIX 2.1):** the indicators (the same as the IOC export), the samples as
  observables (file by SHA-256, link by URL), the ATT&CK techniques of the published reports, each
  published report as a note attached to its sample, and a case `report` pointing to everything. Drafts
  and reports under review do not leave.
- **Exportar > Importar pacote STIX…:** choose the file and see, before confirming, what happens to each
  link and file in the package:
  - a **link** becomes a new sample of the case (up to 50 per import), or the existing sample with the
    same link joins; new ones go through the normal submission path (reputation, triage rules,
    assignment, notices to whoever follows the indicator);
  - a **file** only joins if the same SHA-256 was already submitted to DeepLook, because the package
    does not carry the file;
  - the package's domains, IPs and e-mails are only counted: to follow them, use **Importar
    indicadores**.

  The summary of what joined and what was left out goes to the case timeline. Importing the same
  package again duplicates nothing; a closed case does not import.

## Suspicious email (.eml)

Submit the `.eml` of a phishing email as a regular file. The card shows the **Email** section:
sender, Reply-To, recipients, SPF/DKIM/DMARC, the path of the servers, the links (text only) and the
body as text; the HTML is never displayed. Each attachment becomes its own sample ("Attachment of: …"),
with antivirus, reputation and YARA. Parsing uses `postal-mime` (no dependencies).

**Encrypted attachment:** the scam sends the attachment with a password so the filter cannot open
it, and the password goes in the body ("password: 1234", "senha - X"). The passwords cited in the body
and subject (plus `infected`, `malware`, `virus`, `1234`...) open a **password ZIP** attachment, whose
content becomes a child sample (the password that worked shows on the attachment), and **encrypted
Office**: the `oletools` service tries `VelvetSweatshop` (the one Excel uses without asking) and those
passwords with `msoffcrypto`. The decrypted document becomes a child sample, with the full analysis.
**Password 7z and RAR** attachments (including encrypted names) go to the `unpack` service with the same
passwords; 7-Zip tries them one by one, and what opens becomes a child sample, with the password in the
note. The passwords are not kept after the job.

**Outlook `.msg`** files ("Forward as attachment", common in company reports) are read too, by name or
by content. The transport headers they keep go through the same reader as the `.eml` (sender,
SPF/DKIM/DMARC, hops and links), and the attachments become samples, including those of an email
attached inside it. Without headers (a saved draft), the fields come from the Outlook properties.

## Knowledge base

Articles in Markdown about malware families, scams, techniques and procedures
(**Knowledge base**, at the top of the browser). Everyone can read; analysts and admins write,
with preview. Reports cite articles, and each article lists the published reports that cite it. The
Markdown is rendered without HTML, and bare URLs do not become links.

## MITRE ATT&CK

Reports can cite **MITRE ATT&CK** techniques (Enterprise v20.0), by code or
name. The techniques become links and filters (`?attack=T1566`) in the lists and appear on the Dashboard
("most seen"). The list is embedded in `apps/api/src/lib/attack-enterprise.json`,
extracted from [mitre-attack/attack-stix-data](https://github.com/mitre-attack/attack-stix-data);
nothing is queried outside. To update the version, replace the file and publish the API.

ATT&CK® is a registered trademark of The MITRE Corporation; the content is © MITRE and used in accordance
with the [ATT&CK terms of use](https://attack.mitre.org/resources/legal-and-branding/terms-of-use/).

## External reputation

With the keys in `.env`, every submitted sample is **automatically** checked against the enabled services,
in the background, without delaying the upload. The result appears in the **External reputation** section of
the card and in a summary at the top, for example "malicious in 2 of 3 services".

| Indicator | Services |
|---|---|
| File: **SHA-256 only** | VirusTotal, MalwareBazaar, ThreatFox, YARAify, hashlookup (CIRCL), Triage |
| Link: **domain only** | VirusTotal, URLhaus, ThreatFox |
| Link whose host is an IP | VirusTotal, URLhaus, ThreatFox, AbuseIPDB, InternetDB (Shodan) |

- **Family by consensus** (on VirusTotal): the antivirus labels go through
  [AVclass](https://github.com/malicialab/avclass) (MIT), which drops the generic ones ("Trojan",
  "Generic", "Agent"), replaces aliases with the family name ("Agensla" → agenttesla) and only accepts
  what two or more antivirus engines say. The family shows in the VirusTotal summary ("family
  agenttesla (5 antivirus)"). The data lives in `apps/api/src/lib/avclass.json` and is updated by
  `node apps/api/scripts/vendor-avclass.mjs <avclass/data folder>`.
- **YARAify** (abuse.ch, the same `ABUSECH_AUTH_KEY`): the public YARA rules and ClamAV that ran over
  the sample there, including over what their unpacker took out of it. ClamAV is malicious; a rule
  alone, suspicious.
- **hashlookup** (CIRCL, no key, turned on by `HASHLOOKUP_ENABLED=true`): the file is in a set of known
  files (NSRL, distribution packages). It counts as clean reputation, −10 in the risk, and sets apart
  the legitimate file that comes out of an installer.
- **InternetDB** (Shodan, no key, turned on by `INTERNETDB_ENABLED=true`): open ports, tags and CVEs of
  the IP, updated weekly. It is information; Shodan's `c2` or `malware` tag becomes suspicious.

- **Triage** (Recorded Future, with `TRIAGE_API_KEY`, free at tria.ge): the sample already analyzed in
  their public sandbox, with the 1 to 10 score (8 or more is malicious; 6 and 7, suspicious), the family
  and tags of the latest analysis, and a link to it. UnpacMe and InQuest Labs were left out: their
  response formats could not be verified (docs unreachable and no current official client).
- **What leaves the server:** only the indicator. The file never leaves, nor the full URL (with the
  victim's path, email or token).
- **24 h cache** per service and indicator; analysts have "Check again".
- **Limits:** the free VirusTotal allows 4 queries per minute, and the queue respects that
  (batch submissions wait their turn). Its public API is for non-commercial use only.
- **Failures** (key refused, limit, timeout) appear on the service's line and in System status.
- **Warning:** even just the hash reveals to third parties that the sample is being analyzed.

### Link enrichment

In the same section, links get three lookups that are about context rather than reputation. Here too
only the domain (or the IP) leaves, never the URL:

| Row | What it shows | Turned on by |
|---|---|---|
| **Registro (RDAP)** | when the domain was registered, the registrar and the expiry (for an IP: the range, the owner and the country). It asks the RDAP server of the TLD's own registry, found through IANA's public list, with no middleman, and by the registrable domain (`login.banco.com.br` → `banco.com.br`) | `RDAP_ENABLED=true` |
| **Certificados (crt.sh)** | how many public certificates the host has had, the first and the last, and the authorities (Certificate Transparency) | `CT_ENABLED=true` |
| **DNS passivo (VirusTotal)** | which IPs the domain pointed to (or which domains pointed to the IP) | the `VT_API_KEY`; `PASSIVE_DNS_ENABLED=false` turns it off |

- **Off by default** for the two that need no key: without the option in `.env`, no domain goes to a
  service you did not choose. Passive DNS uses VirusTotal, which already receives the domain, and shares
  its quota and queue (4 queries per minute on the free plan).
- **Informational result** (gray): data, no verdict. Two exceptions become **Suspicious**, and count in
  the risk score: a domain registered less than 30 days ago and a host's first certificate less than 14
  days ago, the classic signs of a freshly set-up phishing page.
- **24 h cache**, "Check again" and failures on the row, like the other services. crt.sh is a community
  service and sometimes slow or down: the lookup has 20 s, and a failure does not affect the others.
