import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { getRoomVoiceVideoStats } from "@/core/bridge/voip";
import { useVoiceStore } from "../state/voice-store";
import type { NativeVoiceVideoTrack } from "../model/voice-types";
import { NativeVideoReceiveHealth, type NativeVideoReceiveFailure } from "./native-video-receive-health";

export function useNativeVideoReceiveStatus(track: NativeVoiceVideoTrack) {
  const sessionId = useVoiceStore((state) =>
    state.joinState.status === "success" ? state.joinState.data.sessionId : null,
  );
  const health = useRef(new NativeVideoReceiveHealth());
  const [failure, setFailure] = useState<NativeVideoReceiveFailure | null>(null);
  useEffect(() => {
    const current = new NativeVideoReceiveHealth();
    health.current = current;
    setFailure(null);
    if (!sessionId || track.local) return;
    let cancelled = false;
    let timer: number | undefined;
    async function poll() {
      // Hidden windows intentionally stop drawing; resume with a fresh activity window.
      if (document.hidden) {
        health.current = new NativeVideoReceiveHealth();
        setFailure(null);
      } else {
        const sample = await getRoomVoiceVideoStats(sessionId!, track.participantIdentity, track.trackSid)
          .catch(() => null);
        if (cancelled) return;
        if (sample) setFailure(health.current.sample(sample, performance.now()));
      }
      if (!cancelled) timer = window.setTimeout(() => void poll(), 1_000);
    }
    void poll();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [sessionId, track.local, track.participantIdentity, track.trackSid, track.frameSourceId]);

  const onPresented = useCallback((now: number) => {
    health.current.presented(now);
    setFailure((previous) => previous === null ? previous : null);
  }, []);
  return { failure, onPresented };
}

export function NativeVideoReceiveStatus({ failure }: { failure: NativeVideoReceiveFailure | null }) {
  const { t } = useTranslation();
  if (!failure) return null;
  let message: string;
  switch (failure) {
    case "waiting_for_keyframe": message = t("voice.video.receive.waiting_for_keyframe"); break;
    case "decode": message = t("voice.video.receive.decode"); break;
    case "preparation": message = t("voice.video.receive.preparation"); break;
    case "import": message = t("voice.video.receive.import"); break;
    case "presentation": message = t("voice.video.receive.presentation"); break;
  }
  return (
    <div role="status" className="pointer-events-none absolute inset-x-3 bottom-3 rounded-sm bg-black/80 px-3 py-2 text-center text-sm text-white">
      {message}
    </div>
  );
}
