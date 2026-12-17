---
status: accepted
---

# Coordinators sign in through AuthMedPSU, and who is a coordinator is a list in the service's database

> The token way no longer gives access of its own: it proves who someone is, must name a coordinator account, and is traded for a session in a role (ADR 0031). Accounts are now kept by administrators on the admin page, the command line staying as the bootstrap and break-glass path (ADR 0030).

Until now a coordinator signed in to the screen by pasting a token from the hospital's issuer, or by arriving with one in the address (`#jwt=`). Coordinators now sign in with their faculty account through **AuthMedPSU**, the faculty's single sign-on, the same way the online appointment system signs its staff in (that project's ADR 0001 and 0002): OAuth 2.0 authorization code with PKCE, as a public client, scope `profile`, and who signed in read from UserInfo's `sub`, the staff id. The token way stays, folded under the button, for when AuthMedPSU is down and for the hospital's system that links with `#jwt=`.

AuthMedPSU says who someone is, not that they are a coordinator: anyone with a faculty account, and anyone with ThaID, gets through it. So the service keeps **coordinator accounts**, a table of staff ids in its own database, added and removed by hand with `node src/coordinatorAccountsMain.ts`. A staff id that is not there is refused, and no account is made by signing in.

After the callback the service gives the browser **a session token of its own**, an HS256 JWT signed with a key only it holds, in the address's fragment, and the screen keeps it and sends it like the hospital issuer's token. It lasts 12 hours (`COORDINATOR_SCREEN_SESSION_HOURS`), or until the tab is closed. Whether its staff id still has an account is asked of the database at every request.

## Considered options

- **The list in a file**, read again when it changes, like the workers' secrets. Rejected for the database, which the deployment already backs up and which holds when someone last signed in; the service has no write access to its configuration files.
- **The list in an environment variable.** Rejected: every change would need a redeploy of the stack.
- **Full OpenID Connect**, with the ID token verified against AuthMedPSU's keys. Not possible yet: AuthMedPSU answers 503 to any request with scope `openid` until it has a vault for its signing key. Revisit when its JWKS answers 200.
- **AuthMedPSU's access token as the screen's session.** Rejected: it is AuthMedPSU's, lasts an hour, and would have to be checked against AuthMedPSU at every request.
- **A session cookie** instead of a bearer token. Rejected: the screen's API, the staff's and the survey's all take bearer tokens, the screen already keeps one in `sessionStorage`, and a cookie would need CSRF protection on every request that acts.

## Consequences

- AuthMedPSU sends no `state` back, so none is sent and PKCE keeps a code from another browser out (RFC 9700 §2.1). The PKCE verifier waits in an `HttpOnly`, `SameSite=Lax` cookie scoped to the callback's path, for 10 minutes. Never turn PKCE off.
- We rely on UserInfo accepting a token without scope `openid`, against OIDC Core §5.3. If AuthMedPSU fixes that before it can sign ID tokens, the sign-in stops working; the token way still does.
- The redirect URI, `https://<deployment>/coordinator/screen/sso/callback`, must be registered with AuthMedPSU to the letter, for each deployment. It cannot share the appointment system's.
- Of UserInfo only the staff id and the name are kept, the name on the account. Its other fields, the citizen id among them, are never logged or stored (PDPA). The refresh token is thrown away.
- Removing an account shuts its sessions out at the next request. Signing out only forgets the token in the tab; AuthMedPSU's own session stays, so signing in again may go straight through without a password.
- The session key defaults to a key derived from the API secret: rotating the secret signs every coordinator out. `COORDINATOR_SCREEN_SESSION_KEY` sets one of its own.
- A coordinator signed in this way is named in the audit log by their staff id, as `issuer`.
