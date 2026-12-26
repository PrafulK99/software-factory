import { StyleSheet, TextInput, View } from "react-native";
import { Button, SegmentedControl } from "../ui/components/index.ts";
import { spacing, useMobileTheme } from "../ui/theme.ts";
import { offersDictation } from "../voice/controller.ts";
import { voiceAdapters } from "../voice/runtime.ts";
import { VoiceButton } from "../voice/VoiceButton.tsx";
import type { DeliveryMode, DetailState, SessionDetailController } from "./detail.ts";

export function Composer({
  detail,
  state,
}: {
  detail: SessionDetailController;
  state: DetailState;
}) {
  const { colors, styles: base } = useMobileTheme();
  const blocked = state.readOnlyReason !== undefined;
  return (
    <View
      style={[styles.composer, { borderTopColor: colors.border, backgroundColor: colors.surface }]}
    >
      <SegmentedControl<DeliveryMode>
        accessibilityLabel="When to deliver the message"
        value={state.delivery}
        onChange={detail.setDelivery}
        options={[
          { value: "queue", label: "Queue" },
          { value: "interrupt", label: "Interrupt" },
        ]}
      />
      <TextInput
        accessibilityLabel="Message to the agent"
        multiline
        placeholder={state.session?.running ? "Guide the agent…" : "Message the agent…"}
        placeholderTextColor={colors.muted}
        style={[base.input, styles.input]}
        value={state.draft}
        onChangeText={detail.setDraft}
      />
      <View style={styles.actions}>
        {offersDictation(voiceAdapters) && (
          <VoiceButton adapters={voiceAdapters} onTranscript={detail.insertTranscript} />
        )}
        <View style={base.grow} />
        <Button
          label="Send"
          variant="primary"
          loading={state.sending}
          disabled={blocked || !state.draft.trim()}
          onPress={() => void detail.send()}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  composer: { padding: spacing[12], gap: spacing[8], borderTopWidth: StyleSheet.hairlineWidth },
  input: { maxHeight: 120 },
  actions: { flexDirection: "row", alignItems: "flex-start", gap: spacing[8] },
});
