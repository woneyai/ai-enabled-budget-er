# Woney · Canadian bank connections

**Release posture, January 2, 2027.** Private beta with one optional Canadian Plaid pilot owner. Keep registration and other live providers closed. Do not change statement access. Only read-only accounts, reported balances and Transactions are in scope. No transfers, credit decisions, paid add-ons or provider upgrades.

## Operator checklist

The selected Plaid team is approved for production. Treat production as billed. Check existing Items and the current contracted rate before enabling a new connection or increasing a limit. Never use a trial flag as a billing guarantee.

| State | Task and destination | Reason |
| --- | --- | --- |
| verified | [Dashboard](https://dashboard.plaid.com/) lists Canadian Transactions and Sandbox for the previously selected test team | Matches the read-only product scope |
| verified | The approved client lists `https://woneyai.vercel.app/connect/plaid/return` and the Link data transparency description for tracking and managing finances | Web and Expo use this same HTTPS return address |
| verified | [Dashboard](https://dashboard.plaid.com/activity/usage) reported one existing Transactions Item at review | Count it against the operator-approved total of three. At most two additional sessions are authorized. Recheck usage before enabling. |
| needs_human | Set the matching Production credentials only on the Woney API, verify the rate and complete a private bank sign-in | Never put account identifiers, credentials or bank data into the repository. No public access. |
| not_applicable | [Dashboard](https://dashboard.plaid.com/) global webhook subscriptions | This integration sets a per-Item callback at creation |
| not_applicable | [Dashboard](https://dashboard.plaid.com/) Android package or iOS native Link setup | Expo Go opens Woney's HTTPS web flow in the system browser. No embedded WebView or native Plaid SDK is used |

[Trial limits](https://plaid.com/docs/account/billing/) apply to Items, not people. The documented trial permits ten production Items on eligible plans. Removal does not replenish that limit. A paid upgrade can start recurring billing on eligible existing Items. Do not upgrade as part of deployment.

## Configure only after approval

1. Apply migrations through `0028_bank_mfa`. Keep a stable database encryption key. Keep both `WONEY_PLAID_ROLLOUT` and `WONEY_FLINKS_ROLLOUT` disabled on public infrastructure. Do not change the registration or statement flags.
2. Verify the client in the Dashboard. Use a separate restricted staging deployment for tests. The server alone receives `WONEY_PLAID_CLIENT_ID`, `WONEY_PLAID_SECRET` and `WONEY_PLAID_ENV`. Set the environment to `sandbox` with `WONEY_PLAID_ROLLOUT=test` for simulation. Never copy a production credential to a preview build.
3. Use `WONEY_PLAID_COUNTRY_CODES=CA` and `WONEY_PLAID_PRODUCTS=transactions`. The default history request is 365 days. The bank may supply less. Cached balances can be delayed. No real-time Balance product is purchased.
4. For OAuth, the public app origin must appear in `WONEY_CORS_ORIGINS`. Use that exact HTTPS origin for `WONEY_PUBLIC_APP_URL` and append `/connect/plaid/return` for `WONEY_PLAID_REDIRECT_URI`. Register the matching staging or production URI separately. Use no query or fragment. Configure `WONEY_PLAID_WEBHOOK_URL` as the HTTPS API origin followed by `/v1/connections/plaid/webhook`. Render's external URL provides the default.
5. Deploy the restricted backend first. Set `WONEY_PLAID_LIVE_USER_ID` to the verified pilot owner's immutable UUID, `WONEY_PLAID_LIVE_ITEM_LIMIT=2`, `WONEY_PLAID_ENV=production` and `WONEY_PLAID_ROLLOUT=personal` on the API. Never use the old `live` switch. A rollback to the previous build must leave access closed.
6. New Link sessions reserve a lifetime slot before returning the token. The slot is global across households and survives expiration, cancellation, exchange failure and disconnection. Repair and resume do not allocate a new slot. Preserve the `plaid_live_slot` audit records. This limits sessions, not provider invoices. Reconcile with Plaid before any change. Never raise the cap just because an attempt was cancelled.

## Verification and recovery

- Review [automated monitoring and its limits](docs/monitoring.md). Verify operator MFA directly with each provider. Customer authenticator checks cannot establish administrator MFA coverage.
- Test a password or Google session without a recent Woney authenticator check. Hosted Link must stay unloaded until the user verifies their authenticator. Email codes and recovery codes alone cannot authorize bank linking. The server accepts proof for 45 minutes in the same session and reserves 25 minutes of that window for bank redirects when starting Link. The user can still disconnect without a fresh code.
- An owner with MFA chooses or creates a sole-member personal household in Account, selects Plaid in Add an activity and reviews consent. Test and imported histories must stay in a different household. A live household remains private after disconnect.
- In staging Sandbox, use [synthetic credentials](https://plaid.com/docs/sandbox/test-credentials/) with a supported Canadian test bank. Test a second household with different spending, a supported OAuth test institution and update mode. The Tartan-Dominion shortcut tests exchange and ingestion without exercising Link. The older December 23 Sandbox result predates this revision.
- Check the same tab returns with the original Link token. Woney stores encrypted continuation data on the server with a 25-minute expiry and removes expired attempts during subsequent issuance. The tab stores references only. An update must repair the existing Item. An expired or wrong-person callback must fail.
- Check a purchase reduces spending cash flow and a payroll deposit increases it. Repeated sync must not duplicate either. Verify modified, removed, pending and delayed history, cursor mutation retries, invalid signatures, replay and withdrawal. If data is pending, use Account to refresh or reconnect.
- Webhooks verify the signed body before processing and acknowledge before pulling updates. Work and replay suppression are in-process. After a restart, Refresh resumes from the saved cursor. Check cold-start delivery and provide durable retries before scaling public traffic.
- From Expo Go, verify browser sign-in with the same account and selected household, consent, cancellation, return to app, restart and disconnect on physical iOS and Android devices. A different account must not be able to act on the mobile destination.
- To pause access, disable the affected rollout and redeploy. Preserve its original endpoint, environment, encryption key and credentials for removal. Confirm health reports the intended mode, new requests are blocked, and existing authorizations can still be revoked. Pausing alone does not stop provider billing. Disconnect removes upstream access and excludes balances while retaining imported history. Do not drop database tables to roll back the UI.
- Before public registration, verify email delivery, account recovery, data handling and provider cost controls separately. Never log credentials, webhook payloads or financial records.
