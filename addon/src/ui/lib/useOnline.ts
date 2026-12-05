import { useEffect, useRef, useState } from "react";

/**
 * Tracks navigator.onLine via the window online/offline events.
 * `onReconnect` runs once each time the connection comes back (use it to retry failed work).
 */
export function useOnline(onReconnect?: () => void): boolean {
    const [online, setOnline] = useState(() => (typeof navigator === "undefined" ? true : navigator.onLine));
    const callback = useRef(onReconnect);
    callback.current = onReconnect;

    useEffect(() => {
        const goOnline = () => {
            setOnline(true);
            callback.current?.();
        };
        const goOffline = () => setOnline(false);
        window.addEventListener("online", goOnline);
        window.addEventListener("offline", goOffline);
        return () => {
            window.removeEventListener("online", goOnline);
            window.removeEventListener("offline", goOffline);
        };
    }, []);

    return online;
}
