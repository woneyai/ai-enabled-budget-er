# Flinks Connect for Canadian bank accounts

The public deployment should keep `WONEY_FLINKS_ROLLOUT=disabled` until the checks below pass. Registration is a separate control. Setting the rollout to `live` allows every eligible signed-in owner on that deployment to initiate a private connection. Use a restricted staging deployment for the first checks.

## Provider prerequisites

1. Confirm Woney has a dedicated [Canadian Flinks Connect instance](https://docs.flinks.com/guides/getting-started/instances), production permission and a commercial agreement covering the intended volume. [Flinks pricing](https://www.flinks.com/pricing) lists Connect Starter at $500 per month for 200 monthly unique connections, with standard one-year terms and possible overages. Confirm currency and the actual terms before signing. Free Toolbox provides simulated accounts only.
2. Ask Flinks to enable [signed webhooks](https://docs.flinks.com/guides/webhooks/hmac-validation) for `GetAccountsDetail` on that instance. Configure HTTPS POST delivery to `/v1/connections/flinks/webhook` on the Woney API. Require a separate HMAC secret per environment. Confirm that Connect triggers the callback automatically after account selection, before Woney calls the data API. Verify that the signed payload contains the original `Tag`, `Login.Id`, `HttpStatusCode`, `ResponseType` and exactly the selected `Accounts[].Id` values. [Flinks webhooks](https://docs.flinks.com/guides/webhooks/introduction) require staging or production. Toolbox cannot verify this contract.
3. Ask Flinks to limit collection to the approved account, balance and transaction data. Confirm that [Connect consent and multiple selection](https://docs.flinks.com/guides/connect/flinks-connect/widget) are enabled, that selection scopes the callback, that scheduled refresh is off, and that server access includes [DeleteCard](https://docs.flinks.com/api/connect/endpoints/account-linking/delete-card). DeleteCard removes all information associated with the login on that instance. Use a dedicated instance where this cannot affect another application.
4. Review the data flow and the privacy notice before launch. A signed webhook can include full account, identity or transaction data. The verifier reads at most 8 MiB in memory, then stores fingerprints only. Disable HTTP transport debug logging, body capture and URL tracing for provider traffic. Never record iframe URLs, authorization tokens, login IDs, raw payloads or MFA codes.

## Configure the restricted deployment

Apply the current database migrations, including `0026_flinks_portals` and `0027_bank_consent`. Configure the following values on the API only, using your hosting provider's secret store.

| Setting | Value |
| --- | --- |
| `WONEY_FLINKS_BASE_URL` | The assigned Canadian API origin in the form `https://<instance>-api.private.fin.ag` |
| `WONEY_FLINKS_CUSTOMER_ID` | The private customer UUID for this instance |
| `WONEY_FLINKS_AUTH_KEY` | The key for generating single-use authorization tokens |
| `WONEY_FLINKS_API_KEY` | The data API key with the required removal permission |
| `WONEY_FLINKS_WEBHOOK_SECRET` | The instance-specific HMAC secret from Flinks |
| `WONEY_FLINKS_DAYS_OF_TRANSACTIONS` | `Days90` or `Days365`, matching the approved history window |
| `WONEY_FLINKS_ROLLOUT` | `live` only for the approved private instance, `test` only for Toolbox |

After restarting, confirm `GET /healthz` reports the expected `flinks_mode` and iframe origin. This checks configuration only. Keep the original database encryption key available. Changing the instance or private customer ID prevents existing grants from refreshing or being removed remotely until their original configuration is restored.

## Verify before public release

- Run the isolated API checks from `backend` with `python -m pytest tests/test_flinks_private.py tests/test_flinks_lifecycle.py tests/test_flinks_parsing.py`. Run `npx playwright test e2e/flinks.spec.ts` against the local fixture build. Neither exercises a production bank.
- Use only provider-approved synthetic accounts on staging. Sign in as an MFA-enabled owner, choose a clean household with no other members, open **Add an activity**, and select **Flinks**. Confirm that cancelling consent or closing Connect imports nothing. Try a household shared with a second user and verify that the API refuses the private connection.
- Select a subset of accounts. Confirm the browser redirect and signed webhook agree. Woney checks a single-use, 30-minute session scoped to the user, household and instance. Confirm only the selected accounts, balances and posted transactions appear. A delayed webhook should show a waiting message. The browser retries only the explicit pending response for about 25 seconds. If confirmation never arrives, investigate the callback configuration and Flinks delivery history before starting a new session.
- Refresh from Account with the user present. Verify both [direct refresh and bank MFA](https://docs.flinks.com/guides/connect/resume-and-reconnect). A pending [account retrieval](https://docs.flinks.com/api/connect/endpoints/account-linking/get-accounts-detail) can be resumed with Sync. Confirm the history stays deduplicated, and changing the returned account set cannot import any extra data. An ordinary sync reads the provider cache. Missing or timezone-ambiguous `Login.LastRefresh` stays unknown. [Nightly refresh](https://docs.flinks.com/guides/connect/nightly-refresh) is off.
- On Expo Go, verify the signed-in browser opens the intended account and household, including on a phone with another browser session. Complete bank MFA and return to Woney. Confirm the same balances and transactions after refresh and restart.
- Confirm disconnect on a disposable private test login. Check that Flinks acknowledges removal, Woney shows disconnected, the credential is cleared, previous history remains and balances are stale. If removal is unconfirmed, sync and reconnect stay blocked. Retry disconnect. If the result remains ambiguous, obtain confirmation from Flinks before any repair. Toolbox disconnect always stays local.

To pause access, set the hosted rollout to `disabled` and redeploy. Leave the private instance configuration, encryption key and data API key intact for pending removals. Resolve abandoned provider authorizations directly with Flinks if a user leaves before connecting. Woney has no authority to delete an unverified login. Keep public rollout disabled if provider behavior, consent, data retention or cost remains unconfirmed.
