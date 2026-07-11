"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { WS_URL } from "@/lib/auth";

export type WsEvent = {
  type: "new_message" | "typing_status" | "messages_read" | "reaction_updated";
  [key: string]: unknown;
};

/**
 * Opens /ws with the session token, reconnects on dropouts,
 * and forwards every server event to `onEvent`.
 */
export function useWebSocket(token: string | null, onEvent: (e: WsEvent) => void) {
  const wsRef = useRef<WebSocket | null>(null);
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent; // always call the latest handler without re-connecting

  const [connected, setConnected] = useState(false);

  useEffect(() => {
    if (!token) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;

    const connect = () => {
      const ws = new WebSocket(`${WS_URL}/ws?token=${encodeURIComponent(token)}`);
      wsRef.current = ws;
      ws.onopen = () => setConnected(true);
      ws.onmessage = (e) => onEventRef.current(JSON.parse(e.data));
      ws.onclose = () => {
        setConnected(false);
        // ponytail: fixed 2s retry; add backoff/jitter if reconnect storms ever matter
        if (!disposed) timer = setTimeout(connect, 2000);
      };
    };
    connect();

    return () => {
      disposed = true;
      clearTimeout(timer);
      wsRef.current?.close();
    };
  }, [token]);

  const send = useCallback((event: object) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(event));
    }
  }, []);

  return { send, connected };
}
