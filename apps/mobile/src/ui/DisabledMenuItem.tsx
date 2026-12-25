import { Button, Text } from "@expo/ui/swift-ui";
import { disabled } from "@expo/ui/swift-ui/modifiers";

/**
 * An item of an iOS system menu that cannot be used now (Menu and RowMenu):
 * the system dims it, and draws the second text as the item's subtitle.
 */
export function DisabledMenuItem({
	label,
	reason,
}: {
	label: string;
	reason: string;
}) {
	return (
		<Button modifiers={[disabled()]}>
			<Text>{label}</Text>
			<Text>{reason}</Text>
		</Button>
	);
}
