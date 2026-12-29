import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Keyboard, Linking, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { ApiError, isMfaChallenge, passwordScore, type MfaChallengeResponse, type UserResponse } from "@woney/api-client";
import { api } from "../api";
import { KeychainUnavailable } from "../session";
import { Action, Engraving, Field, Link, Notice, ui, Wordmark } from "../components/Ledger";
import { PasswordStrength } from "../components/ui";
import { colors } from "../theme";
import { VerificationSetup } from "./VerificationSetup";
import { webOrigin } from "../mobile";
import { failure, outcomeUnknown, useAction, useData } from "./data";

type Mode = "login" | "register" | "reset";
type Challenge = MfaChallengeResponse & { deadline: number };

function AuthHeader() {
  return (
    <View style={{ backgroundColor: colors.text, paddingHorizontal: 26, paddingTop: 36, paddingBottom: 67, gap: 4 }}>
      <Wordmark large />
      <Text style={[ui.body, { color: colors.mint }]}>Money, made clear.</Text>
      <Engraving />
    </View>
  );
}

function Waiting({ label }: { label: string }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), 5_000);
    return () => clearTimeout(timer);
  }, []);
  return (
    <View style={ui.row} accessible accessibilityState={{ busy: true }} accessibilityLiveRegion="polite">
      <ActivityIndicator color={colors.accent} />
      <Text style={[ui.detail, { flex: 1 }]}>{slow ? "Still connecting. This can take about a minute." : label}</Text>
    </View>
  );
}

export type SessionStatus = "checking" | "offline" | "locked" | "signingOut" | "signOutFailed";

export function SessionScreen({ status, onRetry, onSignOut }: {
  status: SessionStatus; onRetry: () => void; onSignOut: () => void;
}) {
  return (
    <ScrollView contentContainerStyle={{ flexGrow: 1 }}>
      <AuthHeader />
      <View style={[ui.sheet, { maxWidth: 460, paddingHorizontal: 24, paddingTop: 31 }]}>
        {status === "checking" || status === "signingOut" ?
          <Waiting label={status === "checking" ? "Checking your sign-in…" : "Signing out…"} /> :
          <>
            <Text accessibilityRole="header" style={ui.heading}>
              {status === "signOutFailed" ? "Sign-out incomplete" : "We couldn’t restore your session"}
            </Text>
            <Text style={ui.detail} accessibilityLiveRegion="polite">
              {status === "offline" ? "Check your connection and try again. You can also sign out on this device."
                : "Unlock your device and try again so Woney can access secure storage."}
            </Text>
            <Action label="Try again" onPress={onRetry} />
            {status === "offline" && <Link label="Sign out" onPress={onSignOut} />}
          </>}
      </View>
    </ScrollView>
  );
}

export function AuthScreen({ onSignedIn, onProfileError }: {
  onSignedIn: (user: UserResponse) => void; onProfileError: () => void;
}) {
  const [mode, setMode] = useState<Mode>("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const options = useData(useCallback(() => api.listOAuthProviders(), []));
  const signupClosed = options.data?.email_signup_available === false;
  const signupOpen = options.data?.email_signup_available === true;
  const availableProviders = options.data?.providers.filter(p =>
    p.enabled && (p.auth_url || (p.id === "google" && p.client_id)) && ["google", "apple"].includes(p.id)
  ) ?? (options.busy && !options.error ? [{ id: "google" }] : []);
  const [pairing, setPairing] = useState(false);
  const [welcome, setWelcome] = useState<UserResponse>();
  const newAccount = useRef(false);
  const [challenge, setChallenge] = useState<Challenge>();
  const [authenticator, setAuthenticator] = useState(false);
  const [linkGoogle, setLinkGoogle] = useState(false);
  const [code, setCode] = useState("");
  const [note, setNote] = useState("");
  const action = useAction();
  const scroll = useRef<ScrollView>(null);
  const emailInput = useRef<TextInput>(null);
  const passInput = useRef<TextInput>(null);
  const otpInput = useRef<TextInput>(null);
  const busy = action.busy;
  const reset = mode === "reset";
  const register = mode === "register";

  function show(next: Mode) {
    setMode(next);
    setPairing(false);
    newAccount.current = false;
    scroll.current?.scrollTo({ y: 0, animated: false });
    setChallenge(undefined);
    setLinkGoogle(false);
    setPassword("");
    setCode("");
    setNote("");
    action.setError("");
  }

  useEffect(() => {
    if (!challenge || busy) return;
    const timer = setTimeout(() => {
      setChallenge(undefined);
      setCode("");
      setNote("");
      action.setError("That code expired. Sign in again for a new code.");
    }, Math.max(0, challenge.deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [challenge, busy, action.setError]);

  function begin(next: MfaChallengeResponse, created = newAccount.current) {
    show("login");
    newAccount.current = created;
    setAuthenticator(next.primary_method === "totp");
    setChallenge({ ...next, deadline: Date.now() + (next.expires_in_seconds ?? 300) * 1000 });
  }

  const change = (fn: (text: string) => void) => (text: string) => {
    fn(text);
    setNote("");
    action.setError("");
  };

  function openProvider(provider: string) {
    if (busy || (register && !signupOpen) || !availableProviders.some(p => p.id === provider)) return;
    Keyboard.dismiss();
    void action.run(provider, async () => {
      const origin = webOrigin(process.env.EXPO_PUBLIC_WEB_URL);
      if (!/^https:\/\/[a-z0-9.-]+$/i.test(origin)) throw new Error();
      setPassword("");
      setCode("");
      setNote("");
      setPairing(true);
      newAccount.current = register;
      const option = options.data?.providers.find(p => p.id === provider);
      const path = provider === "google" && option?.client_id && !option.auth_url
        ? "/login/google?mobile=1&prompt=1" : "/login?mobile=" + provider + "&start=1";
      await Linking.openURL(origin + path + "&intent=" + (register ? "signup" : "login"));
    }, () => {
      setPairing(false);
      return "Couldn’t open the browser. Try signing in with email.";
    });
  }

  function submit() {
    if (busy) return;
    if (pairing) {
      if (!/^[A-Z0-9]{12}$/.test(code.toUpperCase().replace(/[\s-]/g, ""))) {
        action.setError("Enter the 12 letters and numbers shown in your browser.");
        otpInput.current?.focus();
        return;
      }
      Keyboard.dismiss();
      let signedIn = false;
      void action.run("submit", async () => {
        const next = await api.claimMobileHandoff(code);
        if (isMfaChallenge(next)) return begin(next);
        signedIn = true;
        show("login");
        onSignedIn(await api.me());
      }, err => {
        if (signedIn) {
          onProfileError();
          return "";
        }
        if (err instanceof KeychainUnavailable) {
          show("login");
          return "Woney couldn’t save this session. Unlock your device and sign in again.";
        }
        setCode("");
        if (err instanceof ApiError && err.status === 429) return failure(err, "");
        return "Couldn’t pair this sign-in. Check your code or return to sign in and start again.";
      });
      return;
    }
    if (register && !signupOpen) return;
    const address = email.trim();
    if (!challenge && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
      action.setError("Enter an email address, including the domain.");
      emailInput.current?.focus();
      return;
    }
    if (!challenge && !reset && (!password || (register && !passwordScore(password).valid))) {
      action.setError(register ? "Complete each password requirement." : "Enter your password.");
      passInput.current?.focus();
      return;
    }
    if (challenge && (authenticator ? code.trim().length < 6 : !/^\d{6}$/.test(code.trim()))) {
      action.setError(authenticator ? "Enter an authenticator or recovery code." : "Enter the six digits from your email.");
      otpInput.current?.focus();
      return;
    }
    Keyboard.dismiss();
    setNote("");
    let accountCreated = false;
    let signedIn = false;
    void action.run("submit", async () => {
      if (reset) {
        await api.requestPasswordReset(address);
        show("login");
        setNote("If this address has a Woney password, we’ll send a reset link. It expires in one hour.");
        return;
      }
      if (register) {
        await api.register(address, password, name.trim() || address.split("@")[0].slice(0, 120));
        accountCreated = true;
        setMode("login");
      }
      if (challenge) {
        await api.verifyMfa(challenge.challenge_token, code.trim(), challenge.can_link_google === true && linkGoogle);
      } else {
        const result = await api.login(address, password);
        if (isMfaChallenge(result)) {
          begin(result, accountCreated);
          return;
        }
      }
      signedIn = true;
      const offer = newAccount.current || accountCreated;
      show("login");
      const profile = await api.me();
      if (offer && !profile.authenticator_enabled) setWelcome(profile);
      else onSignedIn(profile);
    }, (err) => {
      if (err instanceof KeychainUnavailable) {
        show("login");
        return "Woney couldn’t save this session. Unlock your device and sign in again.";
      }
      if (signedIn) {
        onProfileError();
        return "";
      }
      if (accountCreated) {
        show("login");
        return "Your account was created. Sign in again to request your verification code.";
      }
      if (err instanceof ApiError) {
        if (err.status === 409 && challenge && linkGoogle) {
          show("login");
          return "We couldn’t link Google. Please sign in again.";
        }
        if (err.status === 409) return "This email already has an account. Sign in or reset your password.";
        if (err.status === 401) {
          if (challenge && /expired/i.test(err.detail)) {
            show("login");
            return "Your code expired. Please sign in again.";
          }
          return challenge ? "Check the code and try again." : "Check your email and password, then try again.";
        }
        if (err.status === 503) return "Sign-in is temporarily unavailable. Please try again later.";
      }
      if (register && outcomeUnknown(err)) {
        show("login");
        return "We couldn’t confirm account creation. Try signing in before registering again.";
      }
      return failure(err, "Check the details and try again.");
    });
  }

  if (welcome) return (
    <ScrollView contentContainerStyle={ui.sheet} keyboardShouldPersistTaps="handled">
      <Text style={ui.mast} accessibilityRole="header">You’re verified.</Text>
      <VerificationSetup user={welcome} onChanged={setWelcome} onContinue={() => onSignedIn(welcome)} />
    </ScrollView>
  );

  const title = pairing ? "Pair your phone" : challenge ? "Confirm it’s you" : register ? "Create an account" : reset ? "Reset password" : "Welcome back";
  const button = pairing ? "Pair and continue" : challenge ? (linkGoogle ? "Verify and link Google" : "Verify")
    : register ? "Create account" : reset ? "Send reset link" : "Sign in";
  const inline = challenge?.primary_method === "inline";
  const linkDetail = authenticator ? "You can still use your password. Your authenticator remains required."
    : "Skip email codes next time you use Google. Your password will still work.";
  return (
    <ScrollView ref={scroll} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" style={{ backgroundColor: colors.card }}
      contentContainerStyle={{ flexGrow: 1 }}>
      <AuthHeader />
      <View style={[ui.sheet, { maxWidth: 460, paddingHorizontal: 24, paddingTop: 31 }]}>
        <Text accessibilityRole="header" style={[ui.mast, { fontSize: 31 }]}>{title}</Text>
        {pairing ? (
          <>
            <Text style={ui.detail}>Finish in your browser, then enter the one-time pairing code shown there. Keep this code private.</Text>
            <Field ref={otpInput} label="Pairing code" placeholder="XXXX-XXXX-XXXX" value={code}
              onChangeText={change(setCode)} editable={!busy} maxLength={16} autoCapitalize="characters"
              autoCorrect={false} autoComplete="off" onSubmitEditing={submit} />
          </>
        ) : challenge ? (
          <>
            <Text style={ui.detail}>
              {authenticator ? "Enter your authenticator code or a recovery code."
                : inline ? "Email delivery is unavailable."
                : "Enter the six-digit code sent to your email."}
            </Text>
            {__DEV__ && inline && !authenticator && challenge.dev_code && (
              <Text style={ui.detail}>Development code {challenge.dev_code}</Text>
            )}
            {challenge.can_link_google && (
              <Pressable accessibilityRole="checkbox" accessibilityLabel="Link this Google account"
                accessibilityState={{ checked: linkGoogle, disabled: busy }} accessibilityHint={linkDetail}
                disabled={busy} style={[ui.row, { minHeight: 44, alignItems: "flex-start" }]}
                onPress={() => setLinkGoogle(value => !value)}>
                <Text style={{ fontSize: 21, color: linkGoogle ? colors.positive : colors.muted }}>
                  {linkGoogle ? "☑" : "☐"}
                </Text>
                <View style={[ui.grow, { gap: 3 }]}>
                  <Text style={ui.title}>Link this Google account</Text>
                  <Text style={ui.detail}>{linkDetail}</Text>
                </View>
              </Pressable>
            )}
            <Field ref={otpInput} label={authenticator ? "Authenticator or recovery code" : "Verification code"}
              value={code} onChangeText={change(setCode)} editable={!busy} maxLength={authenticator ? 32 : 6}
              keyboardType={authenticator ? "default" : "number-pad"} autoCapitalize="characters" autoCorrect={false}
              textContentType="oneTimeCode" autoComplete="one-time-code" onSubmitEditing={submit} />
          </>
        ) : (
          <>
            {!reset && <>
              <Text style={ui.detail}>{signupClosed ? "Private beta · Existing accounts only" : register
                ? "We’ll send you a verification code, then you can add an authenticator app."
                : "Sign in to your Woney account"}</Text>
              {availableProviders.map(p => (
                <Action key={p.id} label={"Continue with " + (p.id === "apple" ? "Apple" : "Google")} secondary
                  disabled={busy || (register && !signupOpen)} hint="Opens your browser. Return here to pair your phone." busy={action.pending === p.id}
                  onPress={() => openProvider(p.id)} />
              ))}
              {options.error && <Notice message="Couldn’t check sign-in options. You can still try email." retry={options.refresh} />}
            </>}
            {reset && <Text style={ui.detail}>Enter your account email to request a password reset link.</Text>}
            {register && <Field label="Name (optional)" value={name} onChangeText={change(setName)} editable={!busy}
              maxLength={120} textContentType="name" autoComplete="name" returnKeyType="next"
              onSubmitEditing={() => emailInput.current?.focus()} />}
            <Field ref={emailInput} label="Email" value={email} onChangeText={change(setEmail)} editable={!busy}
              autoCapitalize="none" autoCorrect={false} keyboardType="email-address" autoComplete="username"
              textContentType="username" returnKeyType={reset ? "send" : "next"}
              onSubmitEditing={reset ? submit : () => passInput.current?.focus()} />
            {!reset && <Field ref={passInput} label="Password" value={password} onChangeText={change(setPassword)}
              secureTextEntry editable={!busy} autoCapitalize="none" autoCorrect={false}
              autoComplete={register ? "new-password" : "password"} textContentType={register ? "newPassword" : "password"}
              onSubmitEditing={submit} returnKeyType="go" />}
            {register && <PasswordStrength password={password} />}
          </>
        )}
        <Notice message={note} info />
        <Notice message={action.error} />
        <Action label={button} busy={action.pending === "submit"}
          disabled={busy || (register && (!signupOpen || !passwordScore(password).valid))} onPress={submit} />
        {challenge && !authenticator && (
          <Action label="Send a new code" disabled={busy} busy={action.pending === "resend"} secondary
            onPress={() => action.run("resend", async () => {
              const next = await api.resendMfa(challenge.challenge_token);
              begin(next);
              if (next.primary_method === "email") setNote("Check your inbox for a new code.");
            }, (e) => failure(e, "Couldn’t send a new code. Sign in again."))} />
        )}
        {pairing || challenge || register || reset ?
          <Link label="Back to sign in" disabled={busy} onPress={() => show("login")} /> :
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <Link label="Forgot password?" disabled={busy} onPress={() => show("reset")} />
            <Link label="Create account" disabled={!signupOpen || busy || options.busy} onPress={() => show("register")} />
          </View>}
      </View>
    </ScrollView>
  );
}
