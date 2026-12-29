# Woney sign-in

Keep the private beta closed. Make provider changes only in the verified Woney project. Put secrets in Render’s API service settings. Keep them out of Vercel, Expo, Git, logs and chat.

## Google

1. In [Google Auth Platform → Clients](https://console.cloud.google.com/auth/clients), select the existing Woney project and its **Web application** client. Confirm the public client ID matches the current Woney web client. Reuse that client.
2. Keep `https://woneyai.vercel.app` under **Authorized JavaScript origins**. Add `https://woneyai.vercel.app/login/oauth/callback` to **Authorized redirect URIs**. Save the exact URL, including the path and without a trailing slash. [Google requires an exact match](https://developers.google.com/identity/protocols/oauth2/web-server).
3. In the Woney API service on Render, set `WONEY_GOOGLE_OAUTH_CLIENT_ID` and `WONEY_GOOGLE_OAUTH_CLIENT_SECRET` from this same client. If the old secret cannot be retrieved, use the console’s secret management for that client. Preserve any existing integrations.
4. Confirm `WONEY_PUBLIC_APP_URL=https://woneyai.vercel.app` and `WONEY_OAUTH_REDIRECT_URI=https://woneyai.vercel.app/login/oauth/callback`. If `WONEY_CORS_ORIGINS` is set, it must include the exact web origin. Redeploy the API. No provider secrets belong in the mobile app or web bundle.
5. In a private browser tab open [Woney sign-in](https://woneyai.vercel.app/login). Choose **Continue with Google**. The configured redirect opens Google’s account selection on `accounts.google.com` in the same tab. Check the intended tester identity before proceeding. The callback checks the saved state and the API verifies the provider identity.

If the web client has no server secret, Woney keeps [Google Identity Services](https://developers.google.com/identity/gsi/web/guides/display-button) on a separate document. This keeps Google’s script off password, verification and pairing forms. Woney requests the Google prompt, with Google’s own account button available if the browser suppresses it. Selecting an account completes the provider step without an extra confirmation button.

## Apple

Apple stays hidden until configuration is complete. [Apple lists the Developer Program at US$99 per year](https://developer.apple.com/help/account/membership/program-enrollment/), with local prices and limited fee waivers. To keep Woney at zero added cost, proceed only with an existing eligible membership or an approved waiver.

1. In the authorized Apple developer team, enable Sign in with Apple on Woney’s primary App ID. Follow [Apple’s web setup](https://developer.apple.com/help/account/capabilities/configure-sign-in-with-apple-for-the-web/) to register a Services ID associated with that App ID.
2. Register the domain `woneyai.vercel.app` and return URL `https://woneyai.vercel.app/login/oauth/callback`. Keep the Next.js middleware that handles Apple’s form POST.
3. [Create an Apple sign-in key](https://developer.apple.com/help/account/capabilities/create-a-sign-in-with-apple-private-key/) for the primary App ID. Save the private key securely. Configure `WONEY_APPLE_OAUTH_CLIENT_ID` (the Services ID), `WONEY_APPLE_OAUTH_TEAM_ID`, `WONEY_APPLE_OAUTH_KEY_ID` and `WONEY_APPLE_OAUTH_PRIVATE_KEY` (multiline PEM) on the Render API.
4. Register Woney’s outbound email source with the [Apple private relay](https://developer.apple.com/help/account/capabilities/configure-private-email-relay-service/) and verify its sender authentication. Test **Hide My Email** delivery before relying on it for first-time verification. An unverified sending domain may prevent relay delivery.
5. Redeploy and test an authorized Apple tester in the browser and in Expo Go. An unlinked Apple identity cannot create a new account while the private beta is closed.

## What to check

- A returning Google or Apple identity can skip Woney email only after Woney has verified the account and stored the same provider and subject. A fresh signup must still complete verification.
- For a verified Woney account that uses a password, choose **Continue with Google** and select the Google account with the same verified email. To use Google for future sign-ins, check **Link this Google account**, enter the current Woney code and select **Verify and link Google**. Leaving the box unchecked keeps this a one-time sign-in. Requesting a new code clears the checkbox. The option is unavailable if another provider is already linked.
- Linking keeps the password active. The server takes the identity only from the verified Google response, binds it to this account and email and requires successful Woney verification. The offer expires after ten minutes even if the code is resent. A completed or replaced challenge cannot be reused. Migration 0025 adds this option without linking any existing accounts.
- A linked authenticator always requires a fresh time-based code or an unused recovery code. Under [Account → Two-step verification](https://woneyai.vercel.app/account#security), select **Add authenticator app**. Scan the local QR code or enter the manual setup key in a TOTP app, confirm a code and store recovery codes privately.
- Expo Go uses the system browser. Enter the one-time pairing code only in the Woney app on your own phone. A returning verified identity with no enrolled authenticator can finish there. That pairing grant expires in two minutes. Other accounts continue with the appropriate Woney challenge.
- Password reset requests return a [generic response](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html). Accounts without a password and unknown addresses receive no reset email. The API checks the current password and all salted hashes saved since migration 0022. It cannot reconstruct passwords that were replaced before that migration.
