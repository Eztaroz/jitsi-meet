---
status: accepted
---

# The token way only proves who someone is, and is traded for a session in a role

Amends ADR 0022.

The token way (the hospital issuer's token, pasted or sent in `#jwt=`) has let anyone holding such a token act on the coordinator's screen with no coordinator account, and it stays for when AuthMedPSU is down and for the hospital's system that links to the screen. With coordinator roles (ADR 0030) that would be a way round every limit. So the issuer's token now only proves who someone is, as AuthMedPSU does: its `context.user.id` must be the staff id of a coordinator account, or it is refused `403 not_a_coordinator`. `GET /screen/api/roles` takes it, and `POST /screen/api/role` trades it for the service's own session token naming the chosen role. Every other screen route refuses it with `403 no_role_chosen`, and the admin page never takes it.

## Considered options

- **The issuer's token as full access**, as before. Rejected: anyone with an issuer's token would see and steer everything, whatever their account's roles.
- **A role named in the issuer's token.** Rejected: the issuer knows nothing of coordinator roles, and the service would trust another system with its access.
- **Dropping the token way.** Rejected: it is the only way in while AuthMedPSU is down.

## Consequences

- **Check before release:** the issuer's tokens must carry the staff id, and a system that links with `#jwt=` must issue its token in the name of someone who has a coordinator account. A link from a system that issues tokens with no person behind them stops working.
- One rule set for both ways in: the session token from either names the account and, once chosen, the role, and keeps the first token's `exp`, so switching roles never lengthens a session.
