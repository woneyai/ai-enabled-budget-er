import { useState } from "react";
import { Alert, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import {
  ApiError, bucketDraft, bucketLimits, namedBudgetPlan, spendingBuckets,
  type BudgetDetailResponse, type CategoryResponse,
} from "@woney/api-client";
import { api } from "../api";
import { Action, Field, Link, Notice, ui } from "../components/Ledger";
import { colors, money } from "../theme";
import { failure, outcomeUnknown, useAction } from "./data";

type Props = {
  householdId: string;
  currency: string;
  categories: CategoryResponse[];
  budget?: BudgetDetailResponse | null;
  onSaved: (saved: BudgetDetailResponse) => void;
  onClose: (refresh: boolean) => void;
};

export function BudgetEditor({ budget, householdId, currency, categories, onSaved, onClose }: Props) {
  const [base] = useState(budget);
  const [name, setName] = useState(base?.name ?? "");
  const [limits, setLimits] = useState(() => bucketLimits(base));
  const [review, setReview] = useState(false);
  const options = spendingBuckets(categories, base);
  const names = Object.fromEntries(options.map(c => [c.id, c.name]));
  const draft = bucketDraft(limits, names, base);
  const action = useAction();
  const locked = action.busy || review;
  function close() {
    if (action.busy) return;
    if (review || (name === (base?.name ?? "") && JSON.stringify(limits) === JSON.stringify(bucketLimits(base)))) {
      return onClose(review);
    }
    Alert.alert("Discard budget changes?", "Only saved limits will be kept.", [
      { text: "Keep editing", style: "cancel" },
      { text: "Discard", style: "destructive", onPress: () => onClose(false) },
    ]);
  }

  function submit() {
    if (locked) return;
    let request;
    try {
      request = namedBudgetPlan(name, draft, householdId, currency, base);
    } catch (e) {
      action.setError(e instanceof Error ? e.message : "Check your limits.");
      return;
    }
    void action.run("save", async () => onSaved(await api.saveBudgetPlan(request)), e => {
      if (e instanceof ApiError && e.status === 409) {
        setReview(true);
        return "This budget changed elsewhere. Reload before editing.";
      }
      if (outcomeUnknown(e)) setReview(true);
      return failure(e, "Check the name and bucket limits.", true);
    });
  }
  return (
    <Modal visible onRequestClose={close} presentationStyle="fullScreen">
      <SafeAreaView style={[ui.grow, { backgroundColor: colors.card }]} accessibilityViewIsModal>
        <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={ui.grow}>
          <View style={[ui.between, { paddingHorizontal: 18 }]}>
            <Text style={ui.heading} accessibilityRole="header">{base ? "Edit budget" : "Create budget"}</Text>
            <Link label="Cancel" disabled={action.busy} onPress={close} />
          </View>
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={ui.sheet}>
            <Field label="Budget name" placeholder="Everyday spending" maxLength={120}
              value={name} editable={!locked} onChangeText={setName} />
            <Text style={ui.detail}>Each budget compares its own limits with this month’s activity.</Text>
            <Text style={ui.title}>Monthly buckets in {currency}</Text>
            {options.map(({ id, name: category }) => {
              const selected = id in limits;
              const split = draft.splits.has(id);
              return (
                <View key={id} style={ui.entry}>
                  <Pressable accessibilityRole="checkbox" accessibilityLabel={category}
                    accessibilityState={{ checked: selected, disabled: locked || split }}
                    disabled={locked || split} style={[ui.row, { minHeight: 44 }]}
                    onPress={() => {
                      const next = { ...limits };
                      if (selected) delete next[id];
                      else next[id] = bucketLimits(base)[id] ?? "";
                      setLimits(next);
                      action.setError("");
                    }}>
                    <Text style={{ color: selected ? colors.positive : colors.muted, fontSize: 21 }}>{selected ? "☑" : "☐"}</Text>
                    <Text style={[ui.title, ui.grow]}>{category}</Text>
                  </Pressable>
                  {selected && <Field label={category + " monthly limit"} placeholder="0.00"
                    editable={!locked && !split} value={limits[id]} keyboardType="decimal-pad"
                    onChangeText={v => { setLimits({ ...limits, [id]: v }); action.setError(""); }} />}
                  {split && <Text style={ui.detail}>Use the Sankey builder to change this split.</Text>}
                </View>
              );
            })}
          </ScrollView>
          <View style={ui.form}>
            <Notice message={action.error} />
            {draft.unassigned > 0 && <Text style={ui.detail}>Includes {money(draft.unassigned / 100, currency)} unassigned</Text>}
            <View style={ui.between}>
              <View>
                <Text style={ui.detail}>Monthly total</Text>
                <Text style={ui.amount}>{money(draft.total / 100, currency)}</Text>
              </View>
              {review ? <Action label="Reload" onPress={close} /> :
                <Action label="Save budget" onPress={submit} busy={action.busy} disabled={locked} />}
            </View>
          </View>
        </KeyboardAvoidingView>
      </SafeAreaView>
    </Modal>
  );
}
