import React from "react";
import { useTranslation } from "react-i18next";

interface Props {
  children: React.ReactNode;
  content: unknown;
  listItem?: boolean;
}

function UnavailableMessage({ listItem }: { listItem?: boolean }) {
  const { t } = useTranslation();
  const Tag = listItem ? "li" : "span";
  return <Tag className="px-2 text-sm text-muted-foreground">{t("timeline.pins.unavailable", { defaultValue: "Message unavailable" })}</Tag>;
}

export class MessageErrorBoundary extends React.Component<Props, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidUpdate(previous: Props) {
    if (this.state.failed && this.props.content !== previous.content) this.setState({ failed: false });
  }

  override render() {
    return this.state.failed ? <UnavailableMessage listItem={this.props.listItem} /> : this.props.children;
  }
}
