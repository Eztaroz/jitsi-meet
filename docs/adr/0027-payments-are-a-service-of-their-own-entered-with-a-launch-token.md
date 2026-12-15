---
status: accepted
---

# Payments are a service of their own, entered from the patient's app with a launch token

A patient of the telemed postal clinic pays after the call, by transfer to the hospital's central QR code, and finance staff confirm the slip before the medicines are sent (GitLab #25). The patient-facing part, where the patient sees their unpaid charges and sends a slip, is **a service of its own**, `payment/`, and not a part of the coordinator service. Other projects of the hospital will send their patients to the same page, so it knows nothing of encounters, rooms or coordinators: it knows a patient by HN, their unpaid charges in the HIS, and their slips. The coordinator service only reads from it, through its API, to show an encounter's payment to the coordinators.

The patient reaches it from a button on the main menu of the hospital's patient app (moror we care), or from another app the payment service knows. The app does not pass the patient's call token: that token is for Prosody and the room (`aud: jitsi`, a `room` claim, a lifetime of the visit, `deploy/production/JWT-CONTRACT.md`), and a token is meant for one audience only (RFC 8725, section 3.9). Each **launching app** instead signs a **launch token** for the payment service:

- RS256, with a key the app holds, published like the issuers' keys today (the ASAP key server) and looked up by `kid`;
- `iss` the launching app, `aud` `payment`, `sub` the patient's HN;
- `exp` at most five minutes after `iat`, and a `jti` the payment service accepts once only;
- a claim with the address to send the patient back to, which must be on that app's own list of return addresses.

The app opens `https://<deployment>/payment/#launch=<token>`. The token is in the fragment, so no access log on the way keeps it. The page sends it to the service once, and gets back a session token of the service's own, as the coordinator's screen does after AuthMedPSU (ADR 0022). The page never takes a return address from its own URL, so it cannot be used as an open redirect. The contract is written for the launching apps' owners in `payment/LAUNCH-CONTRACT.md`.

Finance's own system (built by the finance developers, not here) confirms or rejects each payment through the payment service's API, which also gives it every slip of a payment, the latest first. When a payment is confirmed or rejected, the payment service calls the launching app's notification API, so the patient hears of it without opening the page. A notification that fails is tried again later, and never undoes the decision.

Slips are kept on the NAS, in a share of their own with an account of its own, apart from the recordings (ADR 0003's sweeper never reaches them, and the recording services cannot read them). Everything else about a payment is in the payment service's own schema, `payment`, on the hospital's MariaDB. The payment service is the only writer of both.

## Considered options

- **The page as a part of the coordinator service.** Rejected: other projects will send their patients to it, and they must not depend on encounters or on the coordinator service being up.
- **Redirect the patient from the page they land on after the call**, with their call token. Rejected: the token is the room's, and it lasts the whole visit. The app's menu is also where the patient finds the payment again later, and where the app notifies them.
- **OAuth 2.0 authorization code with PKCE, the launching app as authorization server**, as in SMART App Launch. The most standard, but it needs every launching app to run an authorization server. A short single-use token signed with keys the issuers already publish gives the same guarantees for a single hop. Revisit if a launching app comes with an OAuth server.
- **A return address in the page's URL.** Rejected: an open redirect.
- **Finance's system reads the payment service's database, or the NAS, directly.** Rejected: two writers of the same rows, and no place to check who may do what. The API is the only way in.
- **Ask finance's system or the app for the status in a loop.** Rejected: the status changes only when finance acts, and that is a call to this service.

## Consequences

- The launching apps' owners (moror we care, through the telelink project) have work to do: a key pair, its public key published, and the launch token minted at the button's press.
- The payment service keeps the `jti` of each launch token it accepts until the token's `exp` has passed.
- Slips are personal financial data. Finance decides how long they are kept; nothing deletes them until then.
- A patient's HN travels in the launch token. The token lasts five minutes and is used once.
