import { EmojiPicker, type EmojiPickerProps } from "@/shared/emoji-picker";

export type ChatEmojiPickerProps = EmojiPickerProps;

export function ChatEmojiPicker(props: ChatEmojiPickerProps) {
  return <EmojiPicker {...props} />;
}
