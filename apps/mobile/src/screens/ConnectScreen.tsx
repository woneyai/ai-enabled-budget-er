import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Linking, Pressable, Text, View } from "react-native";
import { bankVisitPath, canLinkBank, defaultView, matchesLabel } from "@woney/api-client";
import { ViewControls } from "../components/ViewControls";
import { api } from "../api";
import { Action, Icon, Link, Notice, Page, ui } from "../components/Ledger";
import { bankSyncLabel, bankVisitResult, canManageBank, connectUrl, type BankVisit, type ConnectTab } from "../mobile";
import { colors } from "../theme";
import { failure, useAction, useData } from "./data";

const options: { id: ConnectTab; name: string; detail: string }[] = [
  { id: "plaid", name: "Link with Plaid", detail: "Choose a supported Canadian bank." },
  { id: "flinks", name: "Link with Flinks", detail: "Choose Flinks for a supported Canadian institution." },
  { id: "brokerages", name: "Link a brokerage", detail: "Import holdings from Wealthsimple or Interactive Brokers with SnapTrade." },
];

export function ConnectScreen({ householdId, onReturn, onHome, onUpload }: {
  householdId: string; onReturn: () => void; onHome: () => void; onUpload: () => void;
}) {
  const opening = useAction();
  const status = useData(useCallback(() => api.getBankStatus(), []));
  const initial = defaultView("", 0);
  const [view, setView] = useState(initial);
  const resource = useData(useCallback(() => api.listConnections(householdId), [householdId]), householdId);
  const pending = useRef<BankVisit | null>(null);
  const [visit, setVisit] = useState<BankVisit | null>(null);
  const result = visit && resource.data && !resource.busy && !resource.error
    ? bankVisitResult(visit, resource.data) : null;

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active" || !pending.current) return;
      setVisit(pending.current);
      pending.current = null;
      onReturn();
    });
    return () => subscription.remove();
  }, [onReturn]);

  function connect(tab: ConnectTab | "manage") {
    const before = resource.data;
    if (!before || resource.busy || resource.error) return;
    void opening.run(tab, async () => {
      setVisit(null);
      const { target } = await api.getBankTarget(householdId);
      const origin = new URL(connectUrl("plaid", process.env.EXPO_PUBLIC_WEB_URL)).origin;
      pending.current = { method: tab, before };
      await Linking.openURL(origin + bankVisitPath(tab, target));
    }, () => {
      pending.current = null;
      return "Woney couldn’t open this household in your browser. Try again or use the Woney website.";
    });
  }

  const beta = status.data?.private_beta;
  const personal = resource.data?.some(c => c.bank_mode === "live");
  const methods = options.filter(({ id }) => id === "brokerages"
    ? !beta && status.data?.snaptrade_mode === "live"
    : canLinkBank(status.data, id) && (!personal || (id === "plaid" ? status.data?.plaid_mode : status.data?.flinks_mode) === "live"));
  const blocked = opening.busy || resource.busy || !!resource.error || !resource.data;
  const sampleOnly = status.data?.statements_enabled === false;
  const demo = resource.data?.some(c => c.provider === "demo" && c.status === "active");
  function addSample() {
    void opening.run("demo", async () => {
      await api.createConnection(householdId, "demo-seed:scotia:180");
      onReturn();
      onHome();
    }, e => failure(e, "Couldn’t load the sample bank. Check your activity and try again."));
  }

  return (
    <Page title={beta ? "Add an activity" : "Connect"} subtitle={!status.data ? "Checking available methods…" : !methods.length
      ? personal ? "Bank linking is paused. You can still manage existing connections."
        : "Explore Woney with sample activity. Live bank connections are paused."
      : "Sign in to the same Woney account in your browser. Review what you’ll share, then return here to check the connection."}>
      {beta && !personal && !!resource.data && <View style={ui.form}>
        <Text style={ui.heading}>Sample bank</Text>
        <Text style={ui.detail}>Six months of Canadian pay deposits, bills and purchases across chequing, savings and a credit card.</Text>
        <Action label={demo ? "View sample accounts" : "Load demo data"} onPress={demo ? onHome : addSample}
          disabled={opening.busy || resource.busy} busy={opening.pending === "demo"} />
      </View>}
      {!!status.data && !personal && !!resource.data && <Action label={sampleOnly ? "Sample statement" : "Upload documents"} onPress={onUpload} secondary={beta} />}
      <Notice message={status.error} retry={status.refresh} />
      {!!methods.length && !status.error && <View style={ui.paper}>
        {methods.map(({ id, name, detail }, index) => {
          const mode = id === "plaid" ? status.data?.plaid_mode : id === "flinks" ? status.data?.flinks_mode : status.data?.snaptrade_mode;
          const disabled = blocked || status.busy;
          return (
          <Pressable key={id} accessibilityRole="link" accessibilityHint="Opens Woney in your browser"
            accessibilityState={{ busy: opening.pending === id, disabled }}
            disabled={disabled} onPress={() => connect(id)}
            style={({ pressed }) => [ui.row, ui.entry, !index && { borderTopWidth: 0 }, pressed && { opacity: 0.6 }]}>
            <View style={[ui.grow, { gap: 3 }]}>
              <Text style={ui.link}>{opening.pending === id ? "Opening…" : name}</Text>
              <Text style={ui.detail}>{mode === "test"
                ? id === "flinks" ? "Use Flinks Capital with test details only." : "Use a simulated bank and test details only."
                : detail}</Text>
              <Text style={[ui.caption, mode !== "live" && { color: colors.warning }]}>
                {mode === "live" ? "Live connection" : "Test accounts only"}
              </Text>
            </View>
            <Icon name="external" color={colors.accent} />
          </Pressable>
        );})}
      </View>}
      <Notice message={opening.error} />
      <Text accessibilityRole="header" style={ui.heading}>Your connections</Text>
      <Notice info message={result?.message} />
      {!!resource.data?.length && <ViewControls value={view} onChange={setView} reset={initial}
        scope="connections" labels={resource.data.flatMap((c) => [c.institution_name ?? "", c.provider])} />}
      <Notice message={resource.error} retry={resource.refresh} />
      {resource.data?.filter((c) => {
        const name = `${c.institution_name} ${c.provider}`;
        return matchesLabel(name, view.query) && (!view.exclude || !matchesLabel(name, view.exclude));
      }).map((connection) => (
        <View key={connection.id} style={ui.entry}>
          <Text style={ui.title}>{connection.institution_name || connection.provider}</Text>
          <Text style={ui.detail}>{connection.bank_mode === "test" ? "Test bank · " : ""}{bankSyncLabel(connection.status, connection.last_synced_at)}</Text>
          {connection.provider === "flinks" && connection.bank_mode === "live" && connection.status === "active" &&
            <Text style={ui.detail}>Open Manage linked banks and choose Refresh with Flinks to get new activity.</Text>}
        </View>
      ))}
      {resource.data?.length === 0 && <Text style={ui.detail}>No connections yet. Choose a method above to get started.</Text>}
      {resource.data?.some(canManageBank) && (
        <Link label={opening.pending === "manage" ? "Opening…" : "Manage linked banks"}
          hint="Opens Woney in your browser to sync, reconnect or disconnect a bank"
          disabled={blocked} onPress={() => connect("manage")} />
      )}
      {result?.active && <Action label="View accounts" onPress={onHome} />}
      <Action label="Check connections" secondary busy={resource.busy} onPress={onReturn} />
    </Page>
  );
}
