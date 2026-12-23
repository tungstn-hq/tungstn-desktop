import { useEffect, useState } from "react";

const TYPING_INDICATOR_TRANSITION_MS = 60;

export function useTypingIndicatorState(typingUsers: string[]) {
  const [visible, setVisible] = useState(typingUsers.length > 0);
  const [active, setActive] = useState(typingUsers.length > 0);
  const [users, setUsers] = useState(typingUsers);

  useEffect(() => {
    if (typingUsers.length > 0) {
      setUsers(typingUsers);
      setVisible(true);
      const frame = window.requestAnimationFrame(() => {
        setActive(true);
      });

      return () => {
        window.cancelAnimationFrame(frame);
      };
    }

    setActive(false);
    if (!visible) return undefined;

    const timeout = window.setTimeout(() => {
      setVisible(false);
      setUsers([]);
    }, TYPING_INDICATOR_TRANSITION_MS);

    return () => {
      window.clearTimeout(timeout);
    };
  }, [typingUsers, visible]);

  return { active, users, visible };
}
